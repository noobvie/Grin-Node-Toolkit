// Use strict
"use strict";


// The Nostr rail: pays a Goblin wallet and is paid by one, the slatepack
// travelling as a NIP-17 message over Nostr relays instead of being copied and
// pasted. The protocol and every check that needs no socket are in
// nostr_protocol.js; NIP-44, NIP-59, the Schnorr signatures and bech32 are the
// vendored nostr-tools library's (nostr-tools-2.26.1.js). This file holds what
// needs a key, a socket or a clock:
//
// - the identity: one Nostr key per wallet and network, derived from the
//   wallet's seed at m/0/3/0 (no switch commitment) and hashed with BLAKE2b-256
//   keyed by "Accio Nostr identity v1 <network>". grin-wallet uses m/a/0 for
//   outputs and m/a/1/n for slatepack addresses, so m/0/3 is no key of
//   theirs, and the keyed hash ties the key to its network. It lives in memory
//   while the wallets are unlocked, is zeroed by stop(), is never stored and is
//   shown only as its npub. It is permanent: a new identity is a new wallet.
// - the relay client: NIP-01 (REQ, EVENT, OK, EOSE, CLOSED, NOTICE, CLOSE)
//   and NIP-42. One connection per relay reads for every wallet, until one of
//   our relays sends an AUTH challenge: then each wallet gets a connection of
//   its own there, eight at most, the last one shared. A challenge is answered
//   once, and the subscription and any event refused as auth-required are sent
//   again only when the relay accepts the answer. Where it refuses the answer
//   or closes the subscription, the client asks again after a delay that
//   doubles up to ten minutes, and the relay's OK to a payment doesn't count
//   while it lasts: nobody may be able to read the payment there. No pings: a
//   relay drops an idle socket and the client reconnects, with a capped
//   backoff, while the rail runs.
// - the inbound pipeline, handleWrap(), run in this order, every failure
//   silent: the wrap's shape; a wrap already seen this session; its size; the
//   global unwrap budget (a wrap over it is dropped unmarked, so the next
//   catch-up reads it again, or opened a little later if its wallet waits for
//   a reply); the wrap's own ID and signature, since a relay can state any ID;
//   the wrap marked seen, synchronously, before anything can wait, so the same
//   wrap from two relays runs once; the unwrap (seal signature, rumor author =
//   seal signer); the rumor's shape; kind 14, content size, not our own; age,
//   except for the reply a send waits for; a limit per sender; exactly one
//   plain slatepack; then its slate state. A Standard1 is handed to the wallet's
//   listener as a receive and never awaited: a send holds its wallet's
//   transactions lock until its reply comes, and that reply comes through this
//   same pipeline. A Standard2 goes to the pending send with its slate ID, only
//   from the key the payment was sent to.
// - the pending sends: registered before the payment is published (Goblin
//   answers within seconds), a reply held until the send's dialog can take it
//   and while a file is being picked, the first matching reply consuming the
//   entry. Removed on every exit of the dialog, and by stop().
// - the responder: answers a received payment by wrapping the wallet's reply
//   to the payment's sender, and resolves on the first relay that accepts it.
//
// Nothing starts the rail but start(), which the wallet calls only when the
// user has turned the rail on. Loaded, it opens no socket and makes no request.


// Classes

// Nostr rail class
class NostrRail {

	// Public

		// Constructor
		constructor(options = {}) {

			// Set relays: the user's, or Goblin's defaults
			this.relays = NostrProtocol.filterRelayUrls(("relays" in options === true) ? options["relays"] : NostrProtocol.DEFAULT_RELAYS);

			// Set trigger receive: how a received payment reaches the wallet's listener (start() supplies the real one)
			this.triggerReceive = ("triggerReceive" in options === true) ? options["triggerReceive"] : NostrRail.NO_TRIGGER_RECEIVE;

			// Set create socket
			this.createSocket = ("createSocket" in options === true) ? options["createSocket"] : function(url) {

				// Return a WebSocket to the relay
				return new WebSocket(url);
			};

			// Set running
			this.running = false;

			// Set identities by wallet key path and by public key
			this.identities = new Map();
			this.publicKeys = new Map();

			// Set wraps seen this session (verified ones by ID, forged ones by what they are), unwrap times per relay for the
			// budget, and message times per sender
			this.seenWraps = new Set();
			this.forgedWraps = new Set();
			this.unwrapTimes = new Map();
			this.senderTimes = new Map();

			// Set pending sends by slate ID, and the wraps over the budget kept for them
			this.pendingSends = new Map();
			this.deferredWraps = new Map();
			this.deferredTimeout = NostrRail.NO_TIMEOUT;

			// Set relay clients by URL, and the subscription start
			this.clients = new Map();
			this.since = 0;

			// Set readers: for each of our relays that asks who reads (NIP-42), the clients that share out the wallets, the
			// relay's first client first
			this.readers = new Map();
			this.nextReader = 0;

			// Set changed, called when a relay starts or stops delivering, and the delivery last told
			this.changed = ("changed" in options === true) ? options["changed"] : NostrRail.NO_CHANGED;
			this.lastDelivery = "";

			// Set statistics
			this.statistics = {
				"unwraps": 0,
				"receives": 0,
				"replies": 0,
				"dropped": {}
			};
		}

		// Start
		start(wallets) {

			// Set self
			var self = this;

			// Check if already running
			if(this.running === true) {

				// Return resolved promise
				return Promise.resolve();
			}

			// Set running and the subscription start: Goblin looks back three days, and NIP-59 dates a wrap up to two days early
			this.running = true;
			this.since = Math.floor(Date.now() / 1000) - NostrRail.CATCH_UP_SECONDS;

			// Check if wallets are provided
			if(wallets !== NostrRail.NO_WALLETS) {

				// Check if no trigger receive was given
				if(this.triggerReceive === NostrRail.NO_TRIGGER_RECEIVE) {

					// Set trigger receive to the listener's request receive event, which takes the wallet's lock and records the receive
					this.triggerReceive = function(walletKeyPath, interaction) {

						// Trigger listener request receive event for the interaction
						$(wallets.listener).trigger(Listener.REQUEST_RECEIVE_EVENT, [

							// Interaction
							interaction
						]);
					};
				}

				// Get the open wallets
				var list = wallets.getWallets();
				var opened = [];
				for(var keyPath in list) {
					if(list.hasOwnProperty(keyPath) === true && list[keyPath].isOpen() === true) {
						opened.push(list[keyPath]);
					}
				}

				// Return adding each wallet's identity, then connecting
				return Promise.all(opened.map(function(wallet) {

					// Return adding the wallet; a wallet whose key can't be made has no rail
					return self.addWallet(wallet).catch(function(error) {
					});

				})).then(function() {

					// Connect, unless stop() ran while the keys were being made: a stopped rail opens no socket
					if(self.running === true) {
						self.connect();
					}
				});
			}

			// Connect
			this.connect();

			// Return resolved promise
			return Promise.resolve();
		}

		// Stop
		stop() {

			// Clear running
			this.running = false;

			// Close every socket; their pending publishes and queries reject or end empty
			this.clients.forEach(function(client) {
				client.close();
			});
			this.clients.clear();
			this.readers.clear();

			// Remove every pending send
			Array.from(this.pendingSends.values()).forEach(function(pendingSend) {
				pendingSend.remove();
			});
			this.pendingSends.clear();

			// Securely clear every key, last, once nothing can use one
			this.identities.forEach(function(identity) {
				identity["secretKey"].fill(0);
			});
			this.identities.clear();
			this.publicKeys.clear();

			// Forget this session, so the next unlock's catch-up reads every wrap again
			this.seenWraps.clear();
			this.forgedWraps.clear();
			this.clearDeferredWraps();
			this.unwrapTimes = new Map();
			this.senderTimes.clear();
		}

		// Is running
		isRunning() {

			// Return if running
			return this.running === true;
		}

		// Add wallet
		addWallet(wallet) {

			// Set self
			var self = this;

			// Return promise
			return new Promise(function(resolve, reject) {

				// Check if not running or the wallet isn't open
				if(self.running === false || wallet.isOpen() === false) {

					// Reject error
					reject("Wallet closed.");

					// Return
					return;
				}

				// Return deriving the wallet's key on this network
				return NostrRail.deriveSecretKey(wallet.extendedPrivateKey, Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE).then(function(secretKey) {

					// Check if stopped or the wallet was closed meanwhile
					if(self.running === false || wallet.isOpen() === false) {

						// Securely clear secret key
						secretKey.fill(0);

						// Reject error
						reject("Wallet closed.");
					}

					// Otherwise
					else {

						// Add identity and resolve its public key
						resolve(self.addIdentity(wallet.getKeyPath(), secretKey));
					}

				// Catch errors
				}).catch(function(error) {

					// Reject error
					reject(error);
				});
			});
		}

		// Add identity
		addIdentity(walletKeyPath, secretKey) {

			// The rail owns the key from here and zeroes it when the identity goes
			this.removeIdentity(walletKeyPath);
			var publicKey = NostrTools.getPublicKey(secretKey);
			var identity = {
				"walletKeyPath": walletKeyPath,
				"secretKey": secretKey,
				"publicKey": publicKey
			};
			this.identities.set(walletKeyPath, identity);
			this.publicKeys.set(publicKey, identity);

			// Subscribe for it
			this.subscribe();

			// Return public key
			return publicKey;
		}

		// Remove identity
		removeIdentity(walletKeyPath) {

			// Check if the wallet has an identity
			var identity = this.identities.get(walletKeyPath);
			if(typeof identity !== "undefined") {

				// Remove it and securely clear its key
				this.identities.delete(walletKeyPath);
				this.publicKeys.delete(identity["publicKey"]);
				identity["secretKey"].fill(0);
				this.subscribe();
			}
		}

		// Get npub
		getNpub(walletKeyPath) {

			// Return the wallet's npub, or no npub
			var identity = this.identities.get(walletKeyPath);
			return (typeof identity === "undefined") ? NostrRail.NO_NPUB : NostrRail.npubOf(identity["publicKey"]);
		}

		// Handle wrap
		handleWrap(wrap, relay = NostrRail.NO_RELAY) {

			// Runs to the end without waiting: nothing between the seen check and the mark can yield. Returns its verdict.
			var now = Date.now();

			// Check if stopped: nothing is marked, the next start reads it again
			if(this.running === false) {
				return this.drop("stopped");
			}

			// Check the wrap's shape, its size, if it was seen, and which of our keys it names
			if(typeof wrap !== "object" || wrap === null || wrap["kind"] !== NostrProtocol.GIFT_WRAP_KIND || NostrProtocol.isHexPublicKey(wrap["id"]) === false || typeof wrap["content"] !== "string" || Array.isArray(wrap["tags"]) === false) {
				return this.drop("wrap");
			}
			if(this.seenWraps.has(wrap["id"]) === true) {
				return this.drop("seen");
			}

			// From here to the verification the ID is only what a relay says it is. Nothing is marked under it, or a forged
			// copy from one relay would keep the real wrap of another relay out.
			if(NostrProtocol.utf8Length(wrap["content"]) > NostrProtocol.MAXIMUM_WRAP_CONTENT_BYTES) {
				return this.drop("size");
			}
			var identity = NostrRail.NO_IDENTITY;
			for(var i = 0; i < wrap["tags"]["length"] && identity === NostrRail.NO_IDENTITY; ++i) {
				var tag = wrap["tags"][i];
				if(Array.isArray(tag) === true && tag[0] === "p" && typeof tag[1] === "string" && this.publicKeys.has(tag[1]) === true) {
					identity = this.publicKeys.get(tag[1]);
				}
			}
			if(identity === NostrRail.NO_IDENTITY) {
				return this.drop("recipient");
			}

			// Check if it's a forged one that was opened before
			var fingerprint = NostrRail.fingerprintOf(wrap);
			if(fingerprint === NostrRail.NO_FINGERPRINT) {
				return this.drop("wrap");
			}
			if(this.forgedWraps.has(fingerprint) === true) {
				return this.drop("seen");
			}

			// Check the unwrap budget of the relay that sent it, shared by every wallet: a wrap over it is left unmarked, and
			// kept for later if the wallet waits for a reply, which it could be. Each relay has its own, since a relay can
			// make up any number of wraps and would otherwise spend what the others' real ones need.
			var times = this.unwrapTimes.get(relay) || [];
			this.unwrapTimes.set(relay, times);
			while(times["length"] !== 0 && times[0] <= now - NostrRail.BUDGET_WINDOW_MILLISECONDS) {
				times.shift();
			}
			if(times["length"] >= NostrRail.UNWRAP_BUDGET) {
				return (this.deferWrap(wrap, fingerprint, identity, relay) === true) ? NostrRail.DEFERRED_VERDICT : this.drop("budget");
			}
			times.push(now);

			// Return opening it
			return this.openWrap(wrap, fingerprint, identity, now);
		}

		// Open wrap
		openWrap(wrap, fingerprint, identity, now) {

			// Runs to the end without waiting, like handleWrap(), its only caller but readDeferredWrap(). Check that the wrap
			// is the event its ID and signature say, and mark it seen. Each set forgets its oldest entry when it's full: a
			// wrap read a second time is stopped by its slate, which the wallet's listener refuses once received, and by its
			// send, which takes one reply.
			++this.statistics["unwraps"];
			if(NostrTools.verifyEvent(wrap) !== true) {
				NostrRail.addBounded(this.forgedWraps, fingerprint, NostrRail.MAXIMUM_FORGED_WRAPS);
				return this.drop("unwrap");
			}
			NostrRail.addBounded(this.seenWraps, wrap["id"], NostrRail.MAXIMUM_SEEN_WRAPS);

			// Unwrap it: the library checks the seal's signature and that the rumor's author signed the seal
			try {
				var rumor = NostrTools.nip59.unwrapEvent(wrap, identity["secretKey"]);
			}
			catch(error) {
				return this.drop("unwrap");
			}

			// Check the rumor
			if(NostrProtocol.checkRumorShape(rumor) === false) {
				return this.drop("shape");
			}
			if(rumor["kind"] !== NostrProtocol.RUMOR_KIND) {
				return this.drop("kind");
			}
			if(NostrProtocol.utf8Length(rumor["content"]) > NostrProtocol.MAXIMUM_RUMOR_CONTENT_BYTES) {
				return this.drop("size");
			}
			if(this.publicKeys.has(rumor["pubkey"]) === true) {
				return this.drop("own");
			}

			// Check its age, unless it's the reply a send waits for: that one is bound to the send by its slate ID and the key
			// paid, and a clock that is wrong here would lose it
			if(NostrProtocol.isWithinAgeWindow(rumor["created_at"], Math.floor(now / 1000)) === false && this.isAwaitedReply(rumor) === false) {
				return this.drop("age");
			}
			if(this.allowSender(rumor["pubkey"], now) === false) {
				return this.drop("sender limit");
			}

			// Check that it holds exactly one plain slatepack
			var slatepack = NostrRail.extractInboundSlatepack(rumor["content"]);
			var header = NostrProtocol.readSlatepack(slatepack);
			if(header === NostrProtocol.NO_SLATEPACK) {
				return this.drop("slatepack");
			}
			if(header["mode"] !== NostrProtocol.PLAIN_TEXT_MODE) {
				return this.drop("mode");
			}

			// Dispatch it by its slate's state
			switch(header["state"]) {

				// Standard one: a payment to us
				case NostrProtocol.STANDARD_ONE_STATE:
					this.dispatchReceive(identity, rumor["pubkey"], slatepack);
					return NostrRail.RECEIVE_VERDICT;

				// Standard two: the reply to a payment we sent
				case NostrProtocol.STANDARD_TWO_STATE:
					return this.matchReply(header["id"], rumor["pubkey"], slatepack);

				// Default: an invoice or anything else
				default:
					return this.drop("state");
			}
		}

		// Register pending send
		registerPendingSend(walletKeyPath, slateId, recipientPublicKey) {

			// Register before publishing, so a reply that beats the dialog is held, not lost
			if(this.running === false || this.identities.has(walletKeyPath) === false || /^[0-9a-f]{32}$/u.test(slateId) === false || NostrProtocol.isHexPublicKey(recipientPublicKey) === false) {
				throw "Can't register the send.";
			}
			var previous = this.pendingSends.get(slateId);
			if(typeof previous !== "undefined") {
				previous.remove();
			}
			var pendingSend = new NostrPendingSend(this, walletKeyPath, slateId, recipientPublicKey);
			this.pendingSends.set(slateId, pendingSend);
			return pendingSend;
		}

		// Start send
		startSend(walletKeyPath, recipientPublicKey, slatepack) {

			// Register the send under the S1's slate ID, then publish it. Returns the pending send and the publish's
			// promise, which resolves when a relay accepts the message (not when the recipient has it).
			var header = NostrProtocol.readSlatepack(slatepack);
			if(header === NostrProtocol.NO_SLATEPACK || header["mode"] !== NostrProtocol.PLAIN_TEXT_MODE || header["state"] !== NostrProtocol.STANDARD_ONE_STATE) {
				throw "Not a plain payment slatepack.";
			}
			var pendingSend = this.registerPendingSend(walletKeyPath, header["id"], recipientPublicKey);
			var published = this.sendSlatepack(walletKeyPath, recipientPublicKey, slatepack, true);
			pendingSend.setPublished(published);
			return {
				"pendingSend": pendingSend,
				"published": published
			};
		}

		// Get pending send
		getPendingSend(walletKeyPath) {

			// Return the wallet's open send, or no pending send: a send holds its wallet's transactions lock until it
			// ends, so a wallet has one at most
			var found = NostrRail.NO_PENDING_SEND;
			this.pendingSends.forEach(function(pendingSend) {
				if(pendingSend.walletKeyPath === walletKeyPath && pendingSend.isRemoved() === false) {
					found = pendingSend;
				}
			});
			return found;
		}

		// Get delivering relays
		getDeliveringRelays() {

			// Set self
			var self = this;

			// Return our relays that serve every wallet's subscription now
			return this.relays.filter(function(relay) {
				return self.isDelivering(relay) === true;
			});
		}

		// Has public key
		hasPublicKey(publicKey) {

			// Return if the key is one of this browser's wallets
			return this.publicKeys.has(publicKey) === true;
		}

		// Send slatepack
		sendSlatepack(walletKeyPath, recipientPublicKey, slatepack, waitsForReply = false) {

			// Set self
			var self = this;

			// Return resolving the recipient's relays, then wrapping the slatepack to them and publishing it
			return this.resolveRecipientRelays(recipientPublicKey).then(function(relays) {

				// Check if the wallet was locked meanwhile
				var identity = self.identities.get(walletKeyPath);
				if(self.running === false || typeof identity === "undefined") {
					throw "The Nostr rail stopped.";
				}

				// Return publishing the wrap
				return self.publish(NostrTools.nip59.wrapEvent(NostrProtocol.buildRumorTemplate(slatepack, recipientPublicKey), identity["secretKey"], recipientPublicKey), relays, walletKeyPath, waitsForReply);
			});
		}

		// Resolve recipient relays
		resolveRecipientRelays(recipientPublicKey) {

			// Set self
			var self = this;

			// Return the relays of the recipient's newest kind-10050 list, read from our relays for at most 10 seconds,
			// then ours: a forged list can only add relays
			if(this.running === false) {
				return Promise.reject("The Nostr rail stopped.");
			}
			if(NostrProtocol.isHexPublicKey(recipientPublicKey) === false) {
				return Promise.reject("Invalid recipient.");
			}
			return Promise.all(this.relays.map(function(relay) {
				return self.getClient(relay).query(NostrProtocol.relayListFilter(recipientPublicKey), NostrRail.RELAY_LIST_TIMEOUT_MILLISECONDS);
			})).then(function(results) {
				var events = [].concat.apply([], results);
				return NostrProtocol.unionRelays(NostrProtocol.pickRelayList(events, recipientPublicKey, NostrTools.verifyEvent), self.relays);
			});
		}

		// Publish relay lists
		publishRelayLists(walletKeyPaths = NostrRail.ALL_WALLETS) {

			// Set self
			var self = this;

			// Return publishing each wallet's kind-10050 list of our relays to our relays, or only the given wallets'
			var createdAt = Math.floor(Date.now() / 1000);
			return Promise.all(Array.from(this.identities.values()).filter(function(identity) {
				return walletKeyPaths === NostrRail.ALL_WALLETS || walletKeyPaths.indexOf(identity["walletKeyPath"]) !== -1;
			}).map(function(identity) {
				return self.publish(NostrTools.finalizeEvent(NostrProtocol.buildRelayListTemplate(self.relays, createdAt), identity["secretKey"]), self.relays, identity["walletKeyPath"]);
			}));
		}

		// Publish
		publish(event, relays, walletKeyPath, waitsForReply = false) {

			// Set self
			var self = this;

			// Return promise: resolves with the first relay that accepts the event, rejects when every relay refused it,
			// failed, or did not answer within 30 seconds
			return new Promise(function(resolve, reject) {

				// Check if not running or no relay
				if(self.running === false || relays["length"] === 0) {
					reject("The Nostr rail stopped.");
					return;
				}
				var remaining = relays["length"];
				var settled = false;
				relays.forEach(function(relay) {
					var client = self.getClient(relay, walletKeyPath);
					client.publish(event, NostrRail.PUBLISH_TIMEOUT_MILLISECONDS, walletKeyPath).then(function() {

						// One of our relays that won't serve this wallet its messages would never bring the reply to a payment
						// it sends, so its OK to that payment doesn't count. Our own reply to a payment is different: the
						// payer reads it with another key and can then finalize, so any relay's OK must count, or a payment
						// that goes through would leave no record here.
						var reader = self.findClient(relay, walletKeyPath);
						if(waitsForReply === true && client.isTransient() === false && typeof reader !== "undefined" && reader.isRefusing(walletKeyPath) === true) {
							throw "The relay refuses to be read.";
						}
						if(settled === false) {
							settled = true;
							resolve(relay);
						}
					}).catch(function(error) {
						if(--remaining === 0 && settled === false) {
							settled = true;
							reject("No relay accepted the message.");
						}
					}).finally(function() {
						if(client.isTransient() === true && client.isBusy() === false) {
							self.closeClient(relay);
						}
					});
				});
			});
		}

		// Get responder
		getResponder(walletKeyPath, senderPublicKey) {

			// Return a responder for a payment the wallet receives from the sender
			return new NostrResponder(this, walletKeyPath, senderPublicKey);
		}

		// Derive secret key
		static deriveSecretKey(extendedPrivateKey, isMainnet) {

			// Return promise
			return new Promise(function(resolve, reject) {

				// Create child identifier m/0/3/0
				var childIdentifier = new Identifier().getChild();
				childIdentifier.getPaths()[1] = NostrRail.IDENTITY_PATH_BRANCH;
				childIdentifier.getPaths()[childIdentifier.getDepth() - 1] = NostrRail.IDENTITY_PATH_INDEX;

				// Return deriving the key at that path with no switch type
				return Crypto.deriveSecretKey(extendedPrivateKey, new BigNumber(0), childIdentifier, Crypto.SWITCH_TYPE_NONE).then(function(rootKey) {

					// Hash it with BLAKE2b-256 keyed by the network's label
					var secretKey = Blake2b.compute(Crypto.SECP256K1_SECRET_KEY_LENGTH, rootKey, (new TextEncoder()).encode(NostrRail.identityLabel(isMainnet)));

					// Securely clear root key
					rootKey.fill(0);

					// Check if hashing failed
					if(secretKey === Blake2b.OPERATION_FAILED) {
						reject("Getting the Nostr key failed.");
					}

					// Otherwise check if it isn't a valid secret key, a 2^-128 event that leaves this wallet without the rail
					else if(Secp256k1Zkp.isValidSecretKey(secretKey) !== true) {
						secretKey.fill(0);
						reject("The Nostr key isn't a valid secret key.");
					}

					// Otherwise
					else {
						resolve(secretKey);
					}

				// Catch errors
				}).catch(function(error) {
					reject(error);
				});
			});
		}

		// Identity label
		static identityLabel(isMainnet) {

			// Return the BLAKE2b key: the network is in it, so a testnet wallet never answers a mainnet sender
			return "Accio Nostr identity v1 " + ((isMainnet === true) ? "mainnet" : "testnet");
		}

		// Npub of
		static npubOf(publicKey) {

			// Return the bech32 npub of a hex public key
			return NostrTools.nip19.npubEncode(publicKey);
		}

		// No wallets
		static get NO_WALLETS() {

			// Return no wallets
			return null;
		}

		// No trigger receive
		static get NO_TRIGGER_RECEIVE() {

			// Return no trigger receive
			return null;
		}

		// No changed
		static get NO_CHANGED() {

			// Return no changed
			return null;
		}

		// No client
		static get NO_CLIENT() {

			// Return no client
			return null;
		}

		// Maximum readers
		static get MAXIMUM_READERS() {

			// Return the most connections to one of our relays: with three relays, 24 sockets at most
			return 8;
		}

		// All wallets
		static get ALL_WALLETS() {

			// Return all wallets
			return null;
		}

		// No identity
		static get NO_IDENTITY() {

			// Return no identity
			return null;
		}

		// No npub
		static get NO_NPUB() {

			// Return no npub
			return null;
		}

		// No pending send
		static get NO_PENDING_SEND() {

			// Return no pending send
			return null;
		}

		// Receive verdict
		static get RECEIVE_VERDICT() {

			// Return receive verdict
			return "receive";
		}

		// Reply verdict
		static get REPLY_VERDICT() {

			// Return reply verdict
			return "reply";
		}

		// Deferred verdict
		static get DEFERRED_VERDICT() {

			// Return deferred verdict
			return "deferred";
		}

		// Held verdict
		static get HELD_VERDICT() {

			// Return held verdict
			return "held";
		}

		// Unwrap budget
		static get UNWRAP_BUDGET() {

			// Return the most unwraps a minute, all wallets together: each is two ECDH and two signature checks on the page's thread
			return 120;
		}

		// Maximum seen wraps
		static get MAXIMUM_SEEN_WRAPS() {

			// Return the most verified wraps remembered: more than half an hour of them at the budget's and the deferred
			// wraps' full rate
			return 10000;
		}

		// Maximum forged wraps
		static get MAXIMUM_FORGED_WRAPS() {

			// Return the most forged wraps remembered, which only saves opening one twice
			return 1000;
		}

		// Maximum deferred wraps
		static get MAXIMUM_DEFERRED_WRAPS() {

			// Return the most wraps of one relay kept for a waiting send, each at most 64 KiB
			return 500;
		}

		// Deferred interval milliseconds
		static get DEFERRED_INTERVAL_MILLISECONDS() {

			// Return a quarter of a second between two deferred wraps, so the page stays responsive
			return 250;
		}

		// Sender limit
		static get SENDER_LIMIT() {

			// Return the most messages a sender is read in an hour (Goblin allows a contact 30)
			return 30;
		}

		// Identity path branch
		static get IDENTITY_PATH_BRANCH() {

			// Return identity path branch
			return 3;
		}

		// Identity path index
		static get IDENTITY_PATH_INDEX() {

			// Return identity path index
			return 0;
		}

		// Catch up seconds
		static get CATCH_UP_SECONDS() {

			// Return three days (Goblin's catch-up)
			return 3 * 24 * 60 * 60;
		}

		// Publish timeout milliseconds
		static get PUBLISH_TIMEOUT_MILLISECONDS() {

			// Return 30 seconds
			return 30 * 1000;
		}

		// Relay list timeout milliseconds
		static get RELAY_LIST_TIMEOUT_MILLISECONDS() {

			// Return 10 seconds
			return 10 * 1000;
		}

	// Private

		// Drop
		drop(reason) {

			// Count the drop and return its verdict
			this.statistics["dropped"][reason] = (this.statistics["dropped"][reason] || 0) + 1;
			return "drop: " + reason;
		}

		// Fingerprint of
		static fingerprintOf(wrap) {

			// Return the wrap's stated ID, the hash its ID should be, and its signature. A forged copy of a wrap never shares
			// all three with it. No fingerprint if its fields can't be hashed.
			if(typeof wrap["sig"] !== "string" || wrap["sig"]["length"] > NostrRail.SIGNATURE_LENGTH) {
				return NostrRail.NO_FINGERPRINT;
			}
			try {
				return wrap["id"] + " " + NostrTools.getEventHash(wrap) + " " + wrap["sig"];
			}
			catch(error) {
				return NostrRail.NO_FINGERPRINT;
			}
		}

		// Add bounded
		static addBounded(set, value, maximum) {

			// Add the value, forgetting the oldest one if the set is full
			if(set["size"] >= maximum && set.has(value) === false) {
				set.delete(set.values().next()["value"]);
			}
			set.add(value);
		}

		// Extract inbound slatepack
		static extractInboundSlatepack(content) {

			// Return the message's slatepack, or no slatepack if it's longer than a payment's can be. Decoding Base58 takes
			// time that grows with the square of the length: 28,000 characters stop the page for two seconds, and anyone who
			// knows the npub can send them.
			var slatepack = NostrProtocol.extractSlatepack(content);
			return (slatepack !== NostrProtocol.NO_SLATEPACK && slatepack["length"] > NostrRail.MAXIMUM_INBOUND_ARMOR_LENGTH) ? NostrProtocol.NO_SLATEPACK : slatepack;
		}

		// Maximum inbound armor length
		static get MAXIMUM_INBOUND_ARMOR_LENGTH() {

			// Return the most characters of an armour that is decoded: a Standard1 or a Standard2 takes under 2,000
			return 4096;
		}

		// Is awaited reply
		isAwaitedReply(rumor) {

			// Return if the rumor is a plain Standard2 with the slate ID of an open send, from the key that send went to.
			// Check the key first: anyone can send an old message, and reading a slatepack is the slow part.
			if(Array.from(this.pendingSends.values()).some(function(pendingSend) {
				return pendingSend.getRecipientPublicKey() === rumor["pubkey"];
			}) === false) {
				return false;
			}
			var header = NostrProtocol.readSlatepack(NostrRail.extractInboundSlatepack(rumor["content"]));
			if(header === NostrProtocol.NO_SLATEPACK || header["state"] !== NostrProtocol.STANDARD_TWO_STATE) {
				return false;
			}
			var pendingSend = this.pendingSends.get(header["id"]);
			return typeof pendingSend !== "undefined" && pendingSend.getRecipientPublicKey() === rumor["pubkey"];
		}

		// Is waiting for reply
		isWaitingForReply(walletKeyPath) {

			// Return if the wallet has an open send no reply or file has ended yet
			return Array.from(this.pendingSends.values()).some(function(pendingSend) {
				return pendingSend.walletKeyPath === walletKeyPath && pendingSend.isWaiting() === true;
			});
		}

		// Defer wrap
		deferWrap(wrap, fingerprint, identity, relay) {

			// Anyone can spend the budget with junk, and a wrap doesn't show its sender until it's opened. Keep a wrap to a
			// wallet that waits for a reply and open it soon, unless its stated ID already shows it's forged. Return if it's kept.
			if(this.isWaitingForReply(identity["walletKeyPath"]) === false || fingerprint.indexOf(wrap["id"] + " " + wrap["id"] + " ") !== 0) {
				return false;
			}
			if(this.deferredWraps.has(fingerprint) === false) {
				if(Array.from(this.deferredWraps.values()).filter(function(deferredWrap) {
					return deferredWrap["relay"] === relay;
				})["length"] >= NostrRail.MAXIMUM_DEFERRED_WRAPS) {
					return false;
				}
				this.deferredWraps.set(fingerprint, {
					"wrap": wrap,
					"publicKey": identity["publicKey"],
					"relay": relay
				});
			}
			this.scheduleDeferredWrap();
			return true;
		}

		// Schedule deferred wrap
		scheduleDeferredWrap() {

			// Set self
			var self = this;

			// Open the next deferred wrap after the interval
			if(this.deferredTimeout === NostrRail.NO_TIMEOUT && this.deferredWraps["size"] !== 0) {
				this.deferredTimeout = setTimeout(function() {
					self.deferredTimeout = NostrRail.NO_TIMEOUT;
					self.readDeferredWrap();
					self.scheduleDeferredWrap();
				}, NostrRail.DEFERRED_INTERVAL_MILLISECONDS);
			}
		}

		// Read deferred wrap
		readDeferredWrap() {

			// Open the oldest deferred wrap whose wallet still waits. The others go unmarked, as a wrap over the budget does.
			while(this.running === true && this.deferredWraps["size"] !== 0) {
				var entry = this.deferredWraps.entries().next()["value"];
				this.deferredWraps.delete(entry[0]);
				var identity = this.publicKeys.get(entry[1]["publicKey"]);
				if(typeof identity === "undefined" || this.isWaitingForReply(identity["walletKeyPath"]) === false) {
					this.drop("budget");
				}
				else if(this.seenWraps.has(entry[1]["wrap"]["id"]) === false && this.forgedWraps.has(entry[0]) === false) {
					this.openWrap(entry[1]["wrap"], entry[0], identity, Date.now());
					return;
				}
			}
		}

		// Clear deferred wraps
		clearDeferredWraps() {

			// Forget every deferred wrap
			this.deferredWraps.clear();
			if(this.deferredTimeout !== NostrRail.NO_TIMEOUT) {
				clearTimeout(this.deferredTimeout);
				this.deferredTimeout = NostrRail.NO_TIMEOUT;
			}
		}

		// No relay
		static get NO_RELAY() {

			// Return no relay
			return null;
		}

		// No fingerprint
		static get NO_FINGERPRINT() {

			// Return no fingerprint
			return null;
		}

		// No timeout
		static get NO_TIMEOUT() {

			// Return no timeout
			return null;
		}

		// Signature length
		static get SIGNATURE_LENGTH() {

			// Return the hex length of a Schnorr signature
			return 128;
		}

		// Maximum idle senders
		static get MAXIMUM_IDLE_SENDERS() {

			// Return how many senders are remembered before those of earlier hours are forgotten
			return 1000;
		}

		// Allow sender
		allowSender(senderPublicKey, now) {

			// Forget the senders of earlier hours once there are many
			if(this.senderTimes["size"] >= NostrRail.MAXIMUM_IDLE_SENDERS) {
				var self = this;
				Array.from(this.senderTimes.keys()).forEach(function(sender) {
					var times = self.senderTimes.get(sender);
					if(times["length"] === 0 || times[times["length"] - 1] <= now - NostrRail.SENDER_WINDOW_MILLISECONDS) {
						self.senderTimes.delete(sender);
					}
				});
			}

			// Return if the sender has room left this hour, counting this message
			var times = (this.senderTimes.get(senderPublicKey) || []).filter(function(time) {
				return time > now - NostrRail.SENDER_WINDOW_MILLISECONDS;
			});
			if(times["length"] >= NostrRail.SENDER_LIMIT) {
				this.senderTimes.set(senderPublicKey, times);
				return false;
			}
			times.push(now);
			this.senderTimes.set(senderPublicKey, times);
			return true;
		}

		// Dispatch receive
		dispatchReceive(identity, senderPublicKey, slatepack) {

			// Hand the payment to the wallet's listener as a foreign-API receive, the way a received file is: the
			// listener takes the wallet's lock, refuses a slate ID it has already received, and records the
			// transaction only after the responder has published the reply. Not awaited (see the header).
			var interaction = new Interaction(Interaction.NO_INDEX, identity["walletKeyPath"], Api.FOREIGN_API_URL, "application/json", {

				// Version
				"jsonrpc": JsonRpc.VERSION,

				// ID
				"id": new BigNumber(JsonRpc.DEFAULT_ID),

				// Method
				"method": Api.RECEIVE_TRANSACTION_METHOD,

				// Parameters: the slatepack, no account name, no message
				"params": [slatepack, null, null]

			}, this.getResponder(identity["walletKeyPath"], senderPublicKey));
			++this.statistics["receives"];
			try {
				this.triggerReceive(identity["walletKeyPath"], interaction);
			}
			catch(error) {
			}
		}

		// Match reply
		matchReply(slateId, senderPublicKey, slatepack) {

			// Return the verdict on a Standard2: it must answer an open send with its slate ID and come from the key that send went to
			var pendingSend = this.pendingSends.get(slateId);
			if(typeof pendingSend === "undefined") {
				return this.drop("no send");
			}
			if(pendingSend.getRecipientPublicKey() !== senderPublicKey) {
				return this.drop("wrong sender");
			}
			var verdict = pendingSend.offer(slatepack);
			if(verdict === NostrRail.REPLY_VERDICT || verdict === NostrRail.HELD_VERDICT) {
				++this.statistics["replies"];
				return verdict;
			}
			return this.drop(verdict);
		}

		// Connect
		connect() {

			// Open a client to each of our relays and subscribe
			for(var i = 0; i < this.relays["length"]; ++i) {
				this.getClient(this.relays[i]);
			}
			this.subscribe();
		}

		// Subscribe
		subscribe() {

			// Send each of our relays the subscription for every wallet's key, or close it if there is none. A relay that
			// asks who reads has its wallets shared out instead.
			var publicKeys = Array.from(this.publicKeys.keys());
			for(var i = 0; i < this.relays["length"]; ++i) {
				var client = this.clients.get(this.relays[i]);
				if(this.readers.has(this.relays[i]) === true) {
					this.divideWallets(this.relays[i]);
				}
				else if(typeof client !== "undefined") {
					if(publicKeys["length"] !== 0) {
						client.subscribe(NostrRail.WRAP_SUBSCRIPTION_ID, NostrProtocol.giftWrapFilter(publicKeys, this.since));
					}
					else {
						client.unsubscribe(NostrRail.WRAP_SUBSCRIPTION_ID);
					}
				}
			}
		}

		// Divide wallets
		divideWallets(relay, askingClient = NostrRail.NO_CLIENT) {

			// Set self
			var self = this;

			// One of our relays asks who reads. Such a relay takes one key per connection (strfry) or refuses a
			// subscription that names a key which didn't authenticate (rust-nostr), so a connection naming every wallet
			// reads for one of them at most. Give each wallet a connection of its own. The last one allowed takes all the
			// wallets left, so the number of sockets is bounded.
			if(this.readers.has(relay) === false) {
				this.readers.set(relay, [this.clients.get(relay)]);
			}
			var readers = this.readers.get(relay);
			var changedReaders = new Set();

			// Take the wallets that are gone off their readers, and close a reader left without one. The first stays: it
			// also answers the relay's queries.
			readers.slice().forEach(function(reader, index) {
				var left = reader.getWallets().filter(function(walletKeyPath) {
					return self.identities.has(walletKeyPath) === true;
				});
				if(left["length"] !== reader.getWallets()["length"]) {
					reader.setWallets(left);
					changedReaders.add(reader);
				}
				if(left["length"] === 0 && index !== 0) {
					readers.splice(readers.indexOf(reader), 1);
					changedReaders.delete(reader);
					self.closeClient(reader.getName());
				}
			});

			// Give each wallet without a reader an empty one, a new one, or the last one
			this.identities.forEach(function(identity, walletKeyPath) {
				if(readers.some(function(reader) {
					return reader.getWallets().indexOf(walletKeyPath) !== -1;
				}) === true) {
					return;
				}
				var reader = readers.find(function(reader) {
					return reader.getWallets()["length"] === 0;
				});
				if(typeof reader === "undefined") {
					if(readers["length"] < NostrRail.MAXIMUM_READERS) {
						var name = relay + " " + (self.nextReader++).toFixed();
						reader = new NostrRelay(self, relay, false, name);
						self.clients.set(name, reader);
						readers.push(reader);
					}
					else {
						reader = readers[readers["length"] - 1];
					}
				}
				reader.setWallets(reader.getWallets().concat([walletKeyPath]));
				changedReaders.add(reader);
			});

			// Connect each changed reader again, since a relay may keep the key a connection first gave. The one being
			// asked right now hasn't given one yet.
			changedReaders.forEach(function(reader) {
				if(reader !== askingClient) {
					reader.restart();
				}
			});
		}

		// Find client
		findClient(relay, walletKeyPath) {

			// Return the client a wallet uses on a relay: its reader where the wallets are shared out, else the relay's one
			// client. Undefined if none is open.
			var reader = (this.readers.get(relay) || []).find(function(reader) {
				return reader.getWallets().indexOf(walletKeyPath) !== -1;
			});
			return (typeof reader === "undefined") ? this.clients.get(relay) : reader;
		}

		// Is delivering
		isDelivering(relay) {

			// Return if the relay serves the subscription of every wallet now
			var readers = this.readers.get(relay) || [this.clients.get(relay)];
			return readers.every(function(reader, index) {
				return typeof reader !== "undefined" && (reader.isReading() === true || (readers["length"] > 1 && index === 0 && reader.getWallets()["length"] === 0));
			});
		}

		// Delivery changed
		deliveryChanged() {

			// Tell that the relays which deliver are others than last told
			var delivery = this.getDeliveringRelays().join(" ");
			if(this.running === true && delivery !== this.lastDelivery) {
				this.lastDelivery = delivery;
				if(this.changed !== NostrRail.NO_CHANGED) {
					this.changed();
				}
			}
		}

		// Get client
		getClient(relay, walletKeyPath = NostrRail.ALL_WALLETS) {

			// Return the relay's client, opening one: a relay not in our set gets a transient client, closed once idle
			var client = this.findClient(relay, walletKeyPath);
			if(typeof client === "undefined") {
				client = new NostrRelay(this, relay, this.relays.indexOf(relay) === -1);
				this.clients.set(relay, client);
				client.connect();
			}
			return client;
		}

		// Close client
		closeClient(relay) {

			// Close and forget the relay's client
			var client = this.clients.get(relay);
			if(typeof client !== "undefined") {
				this.clients.delete(relay);
				client.close();
			}
		}

		// Authenticate
		authenticate(client, challenge, walletKeyPaths) {

			// Set self
			var self = this;

			// Answer a relay's NIP-42 challenge once with each given wallet's key, in their order, since a relay may keep the
			// first only. Return the answers' event IDs, each with its wallet.
			var createdAt = Math.floor(Date.now() / 1000);
			var answers = new Map();
			Array.from(new Set(walletKeyPaths)).forEach(function(walletKeyPath) {
				var identity = self.identities.get(walletKeyPath);
				if(typeof identity !== "undefined") {
					var event = NostrTools.finalizeEvent(NostrProtocol.buildAuthenticationTemplate(client.getUrl(), challenge, createdAt), identity["secretKey"]);
					if(client.send(["AUTH", event]) === true) {
						answers.set(event["id"], walletKeyPath);
					}
				}
			});
			return answers;
		}

		// Wrap subscription ID
		static get WRAP_SUBSCRIPTION_ID() {

			// Return wrap subscription ID
			return "accio-wraps";
		}

		// Budget window milliseconds
		static get BUDGET_WINDOW_MILLISECONDS() {

			// Return one minute
			return 60 * 1000;
		}

		// Sender window milliseconds
		static get SENDER_WINDOW_MILLISECONDS() {

			// Return one hour
			return 60 * 60 * 1000;
		}
}

// Nostr pending send class
class NostrPendingSend {

	// Public

		// Constructor
		constructor(rail, walletKeyPath, slateId, recipientPublicKey) {

			// Set rail, wallet key path, slate ID and recipient public key
			this.rail = rail;
			this.walletKeyPath = walletKeyPath;
			this.slateId = slateId;
			this.recipientPublicKey = recipientPublicKey;

			// Set state: no reply yet, none held, no dialog bound, no file being picked
			this.consumed = false;
			this.held = NostrPendingSend.NO_REPLY;
			this.deliver = NostrPendingSend.NO_DELIVER;
			this.picking = false;
			this.removed = false;

			// Set delivery: the publish's outcome once known, and a promise of it that never rejects
			this.accepted = NostrPendingSend.NOT_KNOWN;
			this.delivery = Promise.resolve(false);
		}

		// Set published
		setPublished(published) {

			// Set self
			var self = this;

			// Keep the outcome of publishing the payment: true once a relay accepted it, false if none did
			this.delivery = published.then(function() {
				self.accepted = true;
				return true;
			}, function() {
				self.accepted = false;
				return false;
			});
		}

		// Get delivery
		getDelivery() {

			// Return a promise of whether a relay accepted the payment; it never rejects
			return this.delivery;
		}

		// Is accepted
		isAccepted() {

			// Return true once a relay accepted the payment, false if none did, or not known
			return this.accepted;
		}

		// Get recipient public key
		getRecipientPublicKey() {

			// Return recipient public key
			return this.recipientPublicKey;
		}

		// Get slate ID
		getSlateId() {

			// Return slate ID
			return this.slateId;
		}

		// Bind
		bind(deliver) {

			// The send's dialog can take a reply from now on: deliver one held for it
			if(this.removed === false) {
				this.deliver = deliver;
				this.flush();
			}
		}

		// Start file pick
		startFilePick() {

			// A file picker is open: hold any reply until it closes
			this.picking = true;
		}

		// End file pick
		endFilePick(fileChosen) {

			// The picker closed. A chosen file wins: it consumes the send, so a held reply is discarded and a reply that comes
			// while the file is read is dropped. Otherwise the held reply is delivered.
			this.picking = false;
			if(fileChosen === true) {
				this.consumed = true;
				this.held = NostrPendingSend.NO_REPLY;
			}
			else {
				this.flush();
			}
		}

		// Offer
		offer(slatepack) {

			// The first reply, or a chosen file, consumes the send; any later reply is dropped
			if(this.removed === true || this.consumed === true) {
				return "consumed";
			}
			this.consumed = true;
			this.held = slatepack;
			return (this.flush() === true) ? NostrRail.REPLY_VERDICT : NostrRail.HELD_VERDICT;
		}

		// Remove
		remove() {

			// The send's dialog closed, by any path, or the rail stopped: nothing is delivered from here on
			this.removed = true;
			this.held = NostrPendingSend.NO_REPLY;
			this.deliver = NostrPendingSend.NO_DELIVER;
			if(this.rail.pendingSends.get(this.slateId) === this) {
				this.rail.pendingSends.delete(this.slateId);
			}
		}

		// Is waiting
		isWaiting() {

			// Return if it's open and neither a reply nor a chosen file has ended its wait
			return this.removed === false && this.consumed === false;
		}

		// Is removed
		isRemoved() {

			// Return if removed
			return this.removed === true;
		}

	// Private

		// Flush
		flush() {

			// Deliver the held reply if the dialog is bound and no file is being picked, and return if it was delivered
			if(this.held === NostrPendingSend.NO_REPLY || this.deliver === NostrPendingSend.NO_DELIVER || this.picking === true || this.removed === true) {
				return false;
			}
			var slatepack = this.held;
			this.held = NostrPendingSend.NO_REPLY;
			try {
				this.deliver(slatepack);
			}
			catch(error) {
			}
			return true;
		}

		// No reply
		static get NO_REPLY() {

			// Return no reply
			return null;
		}

		// No deliver
		static get NO_DELIVER() {

			// Return no deliver
			return null;
		}

		// Not known
		static get NOT_KNOWN() {

			// Return not known
			return null;
		}
}

// Nostr responder class
class NostrResponder {

	// Public

		// Constructor
		constructor(rail, walletKeyPath, senderPublicKey) {

			// Set rail, wallet key path and the payment's sender, to whom the reply goes
			this.rail = rail;
			this.walletKeyPath = walletKeyPath;
			this.senderPublicKey = senderPublicKey;
		}

		// Respond with data
		respondWithData(index, response) {

			// Set self
			var self = this;

			// Return promise: resolves once a relay accepted the reply. The listener records the received transaction
			// only then; a rejection leaves no record.
			return new Promise(function(resolve, reject) {

				// Check before building anything that the rail runs and the wallet is still unlocked
				if(self.rail.isRunning() === false || self.rail.identities.has(self.walletKeyPath) === false) {
					reject("The Nostr rail stopped.");
					return;
				}

				// Get the reply: the foreign API's receive answers a slatepack with a slatepack, here a plain Standard2
				var slatepack = (typeof response === "object" && response !== null && typeof response["result"] === "object" && response["result"] !== null) ? response["result"]["Ok"] : NostrProtocol.NO_SLATEPACK;
				var header = NostrProtocol.readSlatepack(slatepack);
				if(header === NostrProtocol.NO_SLATEPACK || NostrProtocol.extractSlatepack(slatepack) !== slatepack || header["mode"] !== NostrProtocol.PLAIN_TEXT_MODE || header["state"] !== NostrProtocol.STANDARD_TWO_STATE) {
					reject("Invalid reply.");
					return;
				}

				// Return sending it to the payment's sender
				return self.rail.sendSlatepack(self.walletKeyPath, self.senderPublicKey, slatepack).then(function(relay) {
					resolve(relay);
				}).catch(function(error) {
					reject(error);
				});
			});
		}

		// Respond with error
		respondWithError(index, error) {

			// Goblin has no error message: send nothing
			return Promise.resolve();
		}
}

// Nostr relay class
class NostrRelay {

	// Public

		// Constructor
		constructor(rail, url, transient, name = url) {

			// Set rail, URL, if transient (a recipient's relay, closed once idle, never reconnected) and the rail's name for
			// the client
			this.rail = rail;
			this.url = url;
			this.transient = transient;
			this.name = name;

			// Set the wallets it authenticates and reads for, once its relay asks who reads
			this.walletKeyPaths = [];

			// Set socket, subscriptions, publishes waiting for OK, queries waiting for EOSE
			this.socket = NostrRelay.NO_SOCKET;
			this.subscriptions = new Map();
			this.publishes = new Map();
			this.queries = new Map();
			this.nextQuery = 0;

			// Set reconnect delay and timer, and closed
			this.delay = NostrRelay.MINIMUM_RECONNECT_DELAY_MILLISECONDS;
			this.reconnectTimeout = NostrRelay.NO_TIMEOUT;
			this.closed = false;

			// Set when the socket opened, this socket's NIP-42 challenges answered, and the answers to the newest one: for each
			// event ID its wallet, and if the relay accepted it
			this.openedAt = NostrRelay.NO_TIME;
			this.challenges = new Set();
			this.authentications = new Map();

			// Set if the relay serves the subscriptions and since when, and the delay and timer for asking again
			this.reading = false;
			this.readingSince = NostrRelay.NO_TIME;
			this.subscriptionDelay = NostrRelay.MINIMUM_SUBSCRIPTION_DELAY_MILLISECONDS;
			this.subscriptionTimeout = NostrRelay.NO_TIMEOUT;

			// Set what the relay refused since it last served the subscriptions: the subscriptions, and wallets' answers
			this.refusedSubscriptions = false;
			this.refusedWallets = new Set();
		}

		// Get name
		getName() {

			// Return the rail's name for the client
			return this.name;
		}

		// Get wallets
		getWallets() {

			// Return the key paths of the wallets it reads for
			return this.walletKeyPaths;
		}

		// Set wallets
		setWallets(walletKeyPaths) {

			// Set self
			var self = this;

			// Keep the wallets and the subscription for their keys alone, sent on the next connect or once the relay
			// accepts our answer to its challenge
			this.walletKeyPaths = walletKeyPaths;
			if(walletKeyPaths["length"] === 0) {
				this.subscriptions.delete(NostrRail.WRAP_SUBSCRIPTION_ID);
			}
			else {
				this.subscriptions.set(NostrRail.WRAP_SUBSCRIPTION_ID, NostrProtocol.giftWrapFilter(walletKeyPaths.map(function(walletKeyPath) {
					return self.rail.identities.get(walletKeyPath)["publicKey"];
				}), this.rail.since));
			}
		}

		// Is reading
		isReading() {

			// Set self
			var self = this;

			// Return if the relay serves the subscriptions, and refused none of the wallets' answers
			return this.reading === true && this.walletKeyPaths.some(function(walletKeyPath) {
				return self.refusedWallets.has(walletKeyPath);
			}) === false;
		}

		// Is refusing
		isRefusing(walletKeyPath) {

			// Return if the relay refused to serve the subscriptions or to take the wallet's answer to its challenge
			return this.refusedSubscriptions === true || (this.reading === false && this.refusedWallets.has(walletKeyPath) === true);
		}

		// Restart
		restart() {

			// Connect again on a new socket. What waits for an answer is sent again on it.
			if(this.closed === true) {
				return;
			}
			var socket = this.socket;
			this.socket = NostrRelay.NO_SOCKET;
			this.endReading();
			if(socket !== NostrRelay.NO_SOCKET) {
				try {
					socket.close();
				}
				catch(error) {
				}
			}
			if(this.reconnectTimeout === NostrRelay.NO_TIMEOUT) {
				this.connect();
			}
		}

		// Get URL
		getUrl() {

			// Return URL
			return this.url;
		}

		// Is transient
		isTransient() {

			// Return if transient
			return this.transient === true;
		}

		// Is busy
		isBusy() {

			// Return if a publish or a query still waits
			return this.publishes["size"] !== 0 || this.queries["size"] !== 0;
		}

		// Connect
		connect() {

			// Set self
			var self = this;

			// Check if closed or already connected
			if(this.closed === true || this.socket !== NostrRelay.NO_SOCKET) {
				return;
			}

			// Open the socket
			try {
				var socket = this.rail.createSocket(this.url);
			}
			catch(error) {
				this.reconnect();
				return;
			}
			this.socket = socket;

			// Socket open: send the subscriptions and the events waiting
			socket.onopen = function() {
				if(self.socket !== socket) {
					return;
				}
				self.openedAt = Date.now();
				self.challenges.clear();
				self.authentications.clear();
				self.refusedWallets.clear();
				self.sendSubscriptions();
				self.queries.forEach(function(query, id) {
					self.send(["REQ", id, query["filter"]]);
				});
				self.publishes.forEach(function(publish) {
					publish["waitingForAuthentication"] = false;
					publish["authenticationRetried"] = false;
					self.send(["EVENT", publish["event"]]);
				});
			};

			// Socket message
			socket.onmessage = function(event) {
				if(self.socket === socket) {
					self.receive(event["data"]);
				}
			};

			// Socket close: reconnect while the rail runs, unless transient
			socket.onclose = function() {
				if(self.socket === socket) {
					self.socket = NostrRelay.NO_SOCKET;
					self.endReading();

					// Start the delay over only after a socket that lasted: a relay that takes one and closes it at once
					// isn't asked every second
					if(self.openedAt !== NostrRelay.NO_TIME && Date.now() - self.openedAt >= NostrRelay.STEADY_MILLISECONDS) {
						self.delay = NostrRelay.MINIMUM_RECONNECT_DELAY_MILLISECONDS;
					}
					self.openedAt = NostrRelay.NO_TIME;
					self.reconnect();
				}
			};

			// Socket error: a close follows
			socket.onerror = function() {
			};
		}

		// Send
		send(message) {

			// Send the message if the socket is open, and return if it was
			if(this.socket !== NostrRelay.NO_SOCKET && this.socket["readyState"] === NostrRelay.SOCKET_OPEN) {
				try {
					this.socket.send(JSON.stringify(message));
					return true;
				}
				catch(error) {
				}
			}
			return false;
		}

		// Subscribe
		subscribe(id, filter) {

			// Keep the subscription, sent again on every connect, and send it now
			this.subscriptions.set(id, filter);
			this.send(["REQ", id, filter]);
		}

		// Unsubscribe
		unsubscribe(id) {

			// Forget the subscription and close it
			if(this.subscriptions.delete(id) === true) {
				this.send(["CLOSE", id]);
			}
		}

		// Publish
		publish(event, timeout, walletKeyPath) {

			// Set self
			var self = this;

			// Return promise: resolves on the relay's OK true for the event, rejects on OK false, the timeout or close
			return new Promise(function(resolve, reject) {
				if(self.closed === true) {
					reject("Closed.");
					return;
				}
				var publish = {
					"event": event,
					"resolve": resolve,
					"reject": reject,
					"walletKeyPath": walletKeyPath,
					"authenticationRetried": false,
					"waitingForAuthentication": false,
					"timeout": setTimeout(function() {
						self.endPublish(event["id"], false);
					}, timeout)
				};
				self.publishes.set(event["id"], publish);
				self.send(["EVENT", event]);
			});
		}

		// Query
		query(filter, timeout) {

			// Set self
			var self = this;

			// Return promise: the events a one-time subscription returns until EOSE, CLOSED, the timeout or close
			return new Promise(function(resolve) {
				if(self.closed === true) {
					resolve([]);
					return;
				}
				var id = "accio-query-" + (self.nextQuery++).toFixed();
				var query = {
					"filter": filter,
					"events": [],
					"resolve": resolve,
					"timeout": setTimeout(function() {
						self.endQuery(id);
					}, timeout)
				};
				self.queries.set(id, query);
				self.send(["REQ", id, filter]);
			});
		}

		// Close
		close() {

			// Set self
			var self = this;

			// Closed for good: no reconnect, every publish rejects, every query ends with what it has, the socket closes
			this.closed = true;
			if(this.reconnectTimeout !== NostrRelay.NO_TIMEOUT) {
				clearTimeout(this.reconnectTimeout);
				this.reconnectTimeout = NostrRelay.NO_TIMEOUT;
			}
			Array.from(this.publishes.keys()).forEach(function(id) {
				self.endPublish(id, false);
			});
			Array.from(this.queries.keys()).forEach(function(id) {
				self.endQuery(id);
			});
			this.subscriptions.clear();
			this.endReading();
			if(this.socket !== NostrRelay.NO_SOCKET) {
				var socket = this.socket;
				this.socket = NostrRelay.NO_SOCKET;
				try {
					socket.close();
				}
				catch(error) {
				}
			}
		}

	// Private

		// Receive
		receive(data) {

			// Set self
			var self = this;

			// Read one relay message
			var message = NostrProtocol.parseRelayMessage(data);
			if(message === NostrProtocol.NO_MESSAGE) {
				return;
			}
			switch(message[0]) {

				// An event for a subscription or a query
				case "EVENT":
					if(this.queries.has(message[1]) === true) {
						var query = this.queries.get(message[1]);
						if(query["events"]["length"] < NostrRelay.MAXIMUM_QUERY_EVENTS) {
							query["events"].push(message[2]);
						}
					}
					else if(this.subscriptions.has(message[1]) === true) {
						this.startReading();
						this.rail.handleWrap(message[2], this.url);
					}
					break;

				// The relay's answer to a published event, or to our answer to its challenge
				case "OK":
					if(this.authentications.has(message[1]) === true) {
						this.endAuthentication(message[1], message[2] === true);
						break;
					}
					var publish = this.publishes.get(message[1]);
					if(typeof publish !== "undefined") {
						if(message[2] === true) {
							this.endPublish(message[1], true);
						}
						else if(typeof message[3] === "string" && message[3].indexOf("auth-required:") === 0 && publish["authenticationRetried"] === false) {
							publish["authenticationRetried"] = true;

							// The relay refused it before it read our answer to its challenge: send it again now if it accepted the
							// answer since, give up if it refused every answer, else wait for the challenge or its verdict
							if(this.hasAuthentication(true) === true) {
								this.send(["EVENT", publish["event"]]);
							}
							else if(this.authentications["size"] !== 0 && this.hasAuthentication(NostrRelay.NOT_ANSWERED) === false) {
								this.endPublish(message[1], false);
							}
							else {
								publish["waitingForAuthentication"] = true;
							}
						}
						else {
							this.endPublish(message[1], false);
						}
					}
					break;

				// The end of the stored events, or a subscription the relay closed
				case "EOSE":
				case "CLOSED":
					if(this.queries.has(message[1]) === true) {
						this.endQuery(message[1]);
					}
					else if(this.subscriptions.has(message[1]) === true) {
						if(message[0] === "EOSE") {
							this.startReading();
						}

						// A subscription closed while our answer to the challenge is out isn't refused yet. Either way nothing
						// comes over it any more: ask again, later each time.
						else {
							if(this.hasAuthentication(NostrRelay.NOT_ANSWERED) === false) {
								this.refusedSubscriptions = true;
							}
							this.endReading();
							this.scheduleSubscriptions();
						}
					}
					break;

				// A NIP-42 challenge: answer it once. A relay repeats its challenge with every subscription it refuses, so
				// nothing is sent again here, only once the relay accepts an answer.
				case "AUTH":
					if(typeof message[1] === "string" && message[1]["length"] <= NostrRelay.MAXIMUM_CHALLENGE_LENGTH && this.challenges.has(message[1]) === false && this.challenges["size"] < NostrRelay.MAXIMUM_CHALLENGES) {

						// Share the wallets out over connections, on our relays only
						if(this.transient === false) {
							this.rail.divideWallets(this.url, this);
						}

						// Answer for the wallets read for, then for those whose events wait. On a recipient's relay those are the
						// only ones: it would otherwise learn every npub in this browser.
						this.challenges.add(message[1]);
						this.authentications.clear();
						this.rail.authenticate(this, message[1], this.walletKeyPaths.concat(Array.from(this.publishes.values()).map(function(publish) {
							return publish["walletKeyPath"];
						}))).forEach(function(walletKeyPath, id) {
							self.authentications.set(id, {
								"walletKeyPath": walletKeyPath,
								"accepted": NostrRelay.NOT_ANSWERED
							});
						});
					}
					break;
			}
		}

		// Has authentication
		hasAuthentication(accepted) {

			// Return if an answer to the newest challenge was accepted (true), refused (false) or has no verdict yet
			return Array.from(this.authentications.values()).some(function(authentication) {
				return authentication["accepted"] === accepted;
			});
		}

		// End authentication
		endAuthentication(id, accepted) {

			// Set self
			var self = this;

			// Keep the relay's first verdict on an answer
			var authentication = this.authentications.get(id);
			if(authentication["accepted"] !== NostrRelay.NOT_ANSWERED) {
				return;
			}
			authentication["accepted"] = accepted;
			if(accepted === true) {
				this.refusedWallets.delete(authentication["walletKeyPath"]);
			}
			else {
				this.refusedWallets.add(authentication["walletKeyPath"]);
			}

			// Once every answer has its verdict, send the subscriptions and the events that waited, once, if one was accepted
			if(this.hasAuthentication(NostrRelay.NOT_ANSWERED) === false) {
				var isAccepted = this.hasAuthentication(true);
				if(isAccepted === true) {
					this.sendSubscriptions();
				}
				else if(this.reading === false) {
					this.scheduleSubscriptions();
				}
				Array.from(this.publishes.entries()).forEach(function(entry) {
					if(entry[1]["waitingForAuthentication"] === true) {
						entry[1]["waitingForAuthentication"] = false;
						if(isAccepted === true) {
							self.send(["EVENT", entry[1]["event"]]);
						}
						else {
							self.endPublish(entry[0], false);
						}
					}
				});
			}
			this.rail.deliveryChanged();
		}

		// Send subscriptions
		sendSubscriptions() {

			// Set self
			var self = this;

			// Send every subscription now, in place of any later attempt
			if(this.subscriptionTimeout !== NostrRelay.NO_TIMEOUT) {
				clearTimeout(this.subscriptionTimeout);
				this.subscriptionTimeout = NostrRelay.NO_TIMEOUT;
			}
			this.subscriptions.forEach(function(filter, id) {
				self.send(["REQ", id, filter]);
			});
		}

		// Schedule subscriptions
		scheduleSubscriptions() {

			// Set self
			var self = this;

			// Send the subscriptions again after a delay that doubles each time
			if(this.closed === true || this.subscriptionTimeout !== NostrRelay.NO_TIMEOUT || this.subscriptions["size"] === 0) {
				return;
			}
			this.subscriptionTimeout = setTimeout(function() {
				self.subscriptionTimeout = NostrRelay.NO_TIMEOUT;

				// Check if the relay took no answer to its challenge: it repeats that challenge on this socket, so only a new
				// socket can bring one to answer
				if(self.challenges["size"] !== 0 && self.hasAuthentication(true) === false) {
					self.refusedSubscriptions = true;
					self.restart();
				}
				else {
					self.sendSubscriptions();
				}
			}, this.subscriptionDelay);
			this.subscriptionDelay = Math.min(this.subscriptionDelay * 2, NostrRelay.MAXIMUM_SUBSCRIPTION_DELAY_MILLISECONDS);
		}

		// Start reading
		startReading() {

			// The relay serves the subscriptions
			this.refusedSubscriptions = false;
			if(this.reading === false) {
				this.reading = true;
				this.readingSince = Date.now();
				this.rail.deliveryChanged();
			}
		}

		// End reading
		endReading() {

			// Nothing comes over the subscriptions any more. Start their delay over only after they were served for a while.
			if(this.subscriptionTimeout !== NostrRelay.NO_TIMEOUT) {
				clearTimeout(this.subscriptionTimeout);
				this.subscriptionTimeout = NostrRelay.NO_TIMEOUT;
			}
			if(this.reading === true) {
				this.reading = false;
				if(Date.now() - this.readingSince >= NostrRelay.STEADY_MILLISECONDS) {
					this.subscriptionDelay = NostrRelay.MINIMUM_SUBSCRIPTION_DELAY_MILLISECONDS;
				}
				this.rail.deliveryChanged();
			}
		}

		// End publish
		endPublish(id, accepted) {

			// Settle the publish
			var publish = this.publishes.get(id);
			if(typeof publish !== "undefined") {
				this.publishes.delete(id);
				clearTimeout(publish["timeout"]);
				if(accepted === true) {
					publish["resolve"]();
				}
				else {
					publish["reject"]("Not accepted.");
				}
			}
		}

		// End query
		endQuery(id) {

			// Settle the query with its events and close its subscription
			var query = this.queries.get(id);
			if(typeof query !== "undefined") {
				this.queries.delete(id);
				clearTimeout(query["timeout"]);
				this.send(["CLOSE", id]);
				query["resolve"](query["events"]);
			}
		}

		// Reconnect
		reconnect() {

			// Set self
			var self = this;

			// A transient client or a stopped rail does not reconnect: what waits fails now
			if(this.closed === true || this.transient === true || this.rail.isRunning() === false) {
				if(this.closed === false) {
					this.close();
				}
				return;
			}
			if(this.reconnectTimeout === NostrRelay.NO_TIMEOUT) {
				this.reconnectTimeout = setTimeout(function() {
					self.reconnectTimeout = NostrRelay.NO_TIMEOUT;
					self.connect();
				}, this.delay);
				this.delay = Math.min(this.delay * 2, NostrRelay.MAXIMUM_RECONNECT_DELAY_MILLISECONDS);
			}
		}

		// No socket
		static get NO_SOCKET() {

			// Return no socket
			return null;
		}

		// No timeout
		static get NO_TIMEOUT() {

			// Return no timeout
			return null;
		}

		// Socket open
		static get SOCKET_OPEN() {

			// Return the WebSocket OPEN ready state
			return 1;
		}

		// Minimum reconnect delay milliseconds
		static get MINIMUM_RECONNECT_DELAY_MILLISECONDS() {

			// Return one second
			return 1000;
		}

		// Maximum reconnect delay milliseconds
		static get MAXIMUM_RECONNECT_DELAY_MILLISECONDS() {

			// Return one minute
			return 60 * 1000;
		}

		// Minimum subscription delay milliseconds
		static get MINIMUM_SUBSCRIPTION_DELAY_MILLISECONDS() {

			// Return five seconds
			return 5 * 1000;
		}

		// Maximum subscription delay milliseconds
		static get MAXIMUM_SUBSCRIPTION_DELAY_MILLISECONDS() {

			// Return ten minutes
			return 10 * 60 * 1000;
		}

		// Steady milliseconds
		static get STEADY_MILLISECONDS() {

			// Return how long a socket or a subscription must last for its delay to start over: one minute
			return 60 * 1000;
		}

		// No time
		static get NO_TIME() {

			// Return no time
			return null;
		}

		// Not answered
		static get NOT_ANSWERED() {

			// Return not answered
			return null;
		}

		// Maximum challenges
		static get MAXIMUM_CHALLENGES() {

			// Return the most NIP-42 challenges answered on one socket
			return 3;
		}

		// Maximum query events
		static get MAXIMUM_QUERY_EVENTS() {

			// Return the most events a query keeps
			return 100;
		}

		// Maximum challenge length
		static get MAXIMUM_CHALLENGE_LENGTH() {

			// Return the longest NIP-42 challenge answered
			return 256;
		}
}

// Nostr rail control class: the wallet's side of the rail. It keeps the two
// settings (off by default, and the relays), runs a rail only while the wallets
// are unlocked and the setting is on, keeps it in step with the wallets created
// and deleted meanwhile, and answers the send screen and the settings screen.
// Wallets owns one; start() is called where the listener starts and stop() on
// every lock.
class NostrRailControl {

	// Public

		// Constructor
		constructor(settings, wallets) {

			// Set settings and wallets
			this.settings = settings;
			this.wallets = wallets;

			// Set the settings' values to their defaults until read
			this.enabled = NostrRailControl.SETTINGS_ENABLE_NOSTR_DEFAULT_VALUE;
			this.relaysText = NostrRailControl.SETTINGS_NOSTR_RELAYS_DEFAULT_VALUE;
			this.requirePaymentProof = false;

			// Set unlocked (between start() and stop()) and no rail
			this.unlocked = false;
			this.rail = NostrRailControl.NO_RAIL;

			// Set self
			var self = this;

			// Once database is initialized
			Database.onceInitialized(function() {

				// Return promise
				return new Promise(function(resolve, reject) {

					// Return creating the settings, then reading them
					return Promise.all([
						self.settings.createValue(NostrRailControl.SETTINGS_ENABLE_NOSTR_NAME, NostrRailControl.SETTINGS_ENABLE_NOSTR_DEFAULT_VALUE),
						self.settings.createValue(NostrRailControl.SETTINGS_NOSTR_RELAYS_NAME, NostrRailControl.SETTINGS_NOSTR_RELAYS_DEFAULT_VALUE)
					]).then(function() {
						return Promise.all([
							self.settings.getValue(NostrRailControl.SETTINGS_ENABLE_NOSTR_NAME),
							self.settings.getValue(NostrRailControl.SETTINGS_NOSTR_RELAYS_NAME)
						]);
					}).then(function(values) {

						// A stored value of another type reads as the default, as the settings screen reads it
						self.enabled = values[0] === true;
						self.relaysText = (typeof values[1] === "string") ? values[1] : NostrRailControl.SETTINGS_NOSTR_RELAYS_DEFAULT_VALUE;
						resolve();

					}).catch(function(error) {
						reject();
					});
				});
			});

			// Settings change event
			$(this.settings).on(Settings.CHANGE_EVENT, function(event, setting) {

				// Check what setting changed
				switch(setting[Settings.DATABASE_SETTING_NAME]) {

					// Enable Nostr: start or stop the rail, and publish the relay list on enable
					case NostrRailControl.SETTINGS_ENABLE_NOSTR_NAME:
						self.enabled = setting[Settings.DATABASE_VALUE_NAME] === true;
						self.restart(true);
						break;

					// Nostr relays: a running rail starts again on the new relays and publishes them
					case NostrRailControl.SETTINGS_NOSTR_RELAYS_NAME:
						self.relaysText = (typeof setting[Settings.DATABASE_VALUE_NAME] === "string") ? setting[Settings.DATABASE_VALUE_NAME] : NostrRailControl.SETTINGS_NOSTR_RELAYS_DEFAULT_VALUE;
						if(self.enabled === true) {
							self.restart(true);
						}
						break;

					// Require payment proof: Goblin pays without a proof, so the status says the rail receives nothing
					case Api.SETTINGS_REQUIRE_PAYMENT_PROOF_NAME:
						self.requirePaymentProof = setting[Settings.DATABASE_VALUE_NAME] === true;
						self.changed();
						break;
				}
			});
		}

		// Start
		start() {

			// Set self
			var self = this;

			// The wallets are unlocked: read require payment proof, then run the rail if it's on. No relay list is
			// published here, only when the rail is turned on or its relays change.
			this.unlocked = true;
			return this.settings.getValue(Api.SETTINGS_REQUIRE_PAYMENT_PROOF_NAME).then(function(value) {
				self.requirePaymentProof = value === true;
			}).catch(function(error) {
			}).then(function() {
				return (self.unlocked === true && self.rail === NostrRailControl.NO_RAIL) ? self.restart(false) : Promise.resolve();
			});
		}

		// Stop
		stop() {

			// The wallets are locked: stop the rail, which closes its sockets, drops its pending sends and zeroes its keys
			this.unlocked = false;
			if(this.rail !== NostrRailControl.NO_RAIL) {
				var rail = this.rail;
				this.rail = NostrRailControl.NO_RAIL;
				rail.stop();
				this.changed();
			}
		}

		// Add wallet
		addWallet(wallet) {

			// Set self
			var self = this;

			// A wallet created or recovered while the rail runs gets its identity and publishes its relay list
			var rail = this.rail;
			if(rail === NostrRailControl.NO_RAIL || rail.isRunning() === false) {
				return;
			}
			rail.addWallet(wallet).then(function() {
				self.changed();
				return rail.publishRelayLists([wallet.getKeyPath()]);
			}).catch(function(error) {
			});
		}

		// Remove wallet
		removeWallet(walletKeyPath) {

			// A wallet deleted while the rail runs loses its identity, and its key is zeroed
			if(this.rail !== NostrRailControl.NO_RAIL) {
				this.rail.removeIdentity(walletKeyPath);
				this.changed();
			}
		}

		// Get rail
		getRail() {

			// Return the running rail, or no rail
			return (this.rail !== NostrRailControl.NO_RAIL && this.rail.isRunning() === true) ? this.rail : NostrRailControl.NO_RAIL;
		}

		// Get relays
		getRelays() {

			// Return the relays the rail uses: Goblin's defaults when none are set, otherwise the valid ones of those set
			// (none, if none is valid: a list that was typed is never replaced by the defaults)
			var text = this.relaysText.trim();
			return NostrProtocol.filterRelayUrls((text["length"] === 0) ? NostrProtocol.DEFAULT_RELAYS : text.split(/[\s,]+/u));
		}

		// Parse destination
		parseDestination(text) {

			// Read a send's recipient with the destination grammar while the rail is turned on, and as nothing of the
			// rail's while it's off: then a recipient is read exactly as without the rail
			if(this.enabled === false) {
				return {
					"type": NostrProtocol.OTHER_DESTINATION
				};
			}
			return NostrProtocol.parseDestination(text, NostrTools.nip19.decode);
		}

		// Is Nostr destination
		static isNostrDestination(destination) {

			// Return if the destination is paid over Nostr
			return destination["type"] === NostrProtocol.NPUB_DESTINATION || destination["type"] === NostrProtocol.NIP05_DESTINATION;
		}

		// Resolve destination
		resolveDestination(destination) {

			// Set self
			var self = this;

			// Return promise: the npub a Nostr destination pays, no recipient for any other destination, or a rejection
			// that says why the destination can't be paid. A name is looked up over NIP-05 (the library refuses a
			// redirect), and the server's answer counts only if its key is a 64-character lower-case hex string.
			if(NostrRailControl.isNostrDestination(destination) === false) {
				return Promise.resolve(NostrRailControl.NO_RECIPIENT);
			}
			var rail = this.getRail();
			if(rail === NostrRailControl.NO_RAIL) {
				return Promise.reject(Language.getDefaultTranslation('Nostr isn\'t connected. Check the Nostr relays in the settings.'));
			}
			var getPublicKey = (destination["type"] === NostrProtocol.NPUB_DESTINATION) ? Promise.resolve(destination["publicKey"]) : new Promise(function(resolve, reject) {
				var timeout = setTimeout(function() {
					reject(Language.getDefaultTranslation('That Nostr name doesn\'t lead to a key.'));
				}, NostrRailControl.NIP05_TIMEOUT_MILLISECONDS);
				NostrTools.nip05.queryProfile(destination["address"]).then(function(answer) {
					clearTimeout(timeout);
					var publicKey = NostrProtocol.checkNip05Answer(answer);
					if(publicKey === NostrProtocol.NO_PUBLIC_KEY) {
						reject(Language.getDefaultTranslation('That Nostr name doesn\'t lead to a key.'));
					}
					else {
						resolve(publicKey);
					}
				}).catch(function(error) {
					clearTimeout(timeout);
					reject(Language.getDefaultTranslation('That Nostr name doesn\'t lead to a key.'));
				});
			});
			return getPublicKey.then(function(publicKey) {

				// A wallet's own messages are dropped on arrival, so a payment between this browser's wallets never arrives
				if(self.getRail() === NostrRailControl.NO_RAIL) {
					return Promise.reject(Language.getDefaultTranslation('Nostr isn\'t connected. Check the Nostr relays in the settings.'));
				}
				if(self.getRail().hasPublicKey(publicKey) === true) {
					return Promise.reject(Language.getDefaultTranslation('Wallets in this browser can\'t pay each other over Nostr.'));
				}
				return NostrRail.npubOf(publicKey);
			});
		}

		// Start send
		startSend(walletKeyPath, url, encodedSlate) {

			// Called by the send dialog before it shows a file send's slatepack. Return the pending send if the
			// destination is an npub and the rail runs (the payment is then registered, then published), or no send:
			// the dialog is then the plain file send.
			var rail = this.getRail();
			if(rail === NostrRailControl.NO_RAIL || typeof encodedSlate !== "string" || typeof url !== "string") {
				return NostrRailControl.NO_SEND;
			}
			var destination = NostrProtocol.parseDestination(url, NostrTools.nip19.decode);
			if(destination["type"] !== NostrProtocol.NPUB_DESTINATION) {
				return NostrRailControl.NO_SEND;
			}
			try {
				return rail.startSend(walletKeyPath, destination["publicKey"], encodedSlate)["pendingSend"];
			}
			catch(error) {
				return NostrRailControl.NO_SEND;
			}
		}

		// Get pending send
		getPendingSend(walletKeyPath) {

			// Return the wallet's open Nostr send, or no send
			var rail = this.getRail();
			var pendingSend = (rail === NostrRailControl.NO_RAIL) ? NostrRail.NO_PENDING_SEND : rail.getPendingSend(walletKeyPath);
			return (pendingSend === NostrRail.NO_PENDING_SEND) ? NostrRailControl.NO_SEND : pendingSend;
		}

		// Get status
		getStatus() {

			// Return what the settings screen shows: if it's on, if a rail runs, its relays that deliver every wallet's
			// messages now and those that don't, if a typed relay was refused, each unlocked wallet's npub, and if require
			// payment proof stops Goblin's payments
			var rail = this.getRail();
			var text = this.relaysText.trim();
			var typed = (text["length"] === 0) ? [] : text.split(/[\s,]+/u);
			var wallets = [];
			if(rail !== NostrRailControl.NO_RAIL) {
				try {
					var list = this.wallets.getWalletsInOrder();
				}
				catch(error) {
					var list = [];
				}
				for(var i = 0; i < list["length"]; ++i) {
					var npub = rail.getNpub(list[i].getKeyPath());
					if(npub !== NostrRail.NO_NPUB) {
						wallets.push({
							"walletKeyPath": list[i].getKeyPath(),
							"name": list[i].getName(),
							"npub": npub
						});
					}
				}
			}
			var relays = (rail !== NostrRailControl.NO_RAIL) ? rail.relays.slice() : this.getRelays();
			var silentRelays = (rail === NostrRailControl.NO_RAIL || wallets["length"] === 0) ? [] : relays.filter(function(relay) {
				return rail.isDelivering(relay) === false;
			});
			return {
				"enabled": this.enabled === true,
				"running": rail !== NostrRailControl.NO_RAIL,
				"relays": relays.filter(function(relay) {
					return silentRelays.indexOf(relay) === -1;
				}),
				"silentRelays": silentRelays,
				"refusedRelays": typed["length"] !== NostrProtocol.filterRelayUrls(typed)["length"],
				"wallets": wallets,
				"requirePaymentProof": this.requirePaymentProof === true
			};
		}

		// Settings enable Nostr name
		static get SETTINGS_ENABLE_NOSTR_NAME() {

			// Return settings enable Nostr name
			return "Enable Nostr";
		}

		// Settings enable Nostr default value
		static get SETTINGS_ENABLE_NOSTR_DEFAULT_VALUE() {

			// Off until the user turns it on: the relays see the visitor's IP address, the wallet's npub and when it's online
			return false;
		}

		// Settings Nostr relays name
		static get SETTINGS_NOSTR_RELAYS_NAME() {

			// Return settings Nostr relays name
			return "Nostr Relays";
		}

		// Settings Nostr relays default value
		static get SETTINGS_NOSTR_RELAYS_DEFAULT_VALUE() {

			// Return empty: Goblin's default relays
			return "";
		}

		// Change event
		static get CHANGE_EVENT() {

			// Return change event: the rail started, stopped, or its wallets or settings changed
			return "NostrRailControlChangeEvent";
		}

		// No rail
		static get NO_RAIL() {

			// Return no rail
			return null;
		}

		// No send
		static get NO_SEND() {

			// Return no send
			return null;
		}

		// No recipient
		static get NO_RECIPIENT() {

			// Return no recipient
			return null;
		}

		// NIP-05 timeout milliseconds
		static get NIP05_TIMEOUT_MILLISECONDS() {

			// Return 15 seconds
			return 15 * 1000;
		}

	// Private

		// Restart
		restart(publish) {

			// Set self
			var self = this;

			// Stop the running rail, then start one if the wallets are unlocked, the rail is on and a relay is valid
			if(this.rail !== NostrRailControl.NO_RAIL) {
				this.rail.stop();
				this.rail = NostrRailControl.NO_RAIL;
			}
			var relays = this.getRelays();
			if(this.unlocked === false || this.enabled === false || relays["length"] === 0) {
				this.changed();
				return Promise.resolve();
			}
			var rail = new NostrRail({
				"relays": relays,
				"changed": function() {

					// A relay started or stopped delivering, which the status shows
					if(self.rail === rail) {
						self.changed();
					}
				}
			});
			this.rail = rail;
			return rail.start(this.wallets).then(function() {
				self.changed();
				if(self.rail === rail && rail.isRunning() === true && publish === true) {
					return rail.publishRelayLists().catch(function(error) {
					});
				}
			});
		}

		// Changed
		changed() {

			// Trigger change event
			$(this).trigger(NostrRailControl.CHANGE_EVENT);
		}
}


// Main function

// Set global object's Nostr rail
globalThis["NostrRail"] = NostrRail;

// Set global object's Nostr rail control
globalThis["NostrRailControl"] = NostrRailControl;
