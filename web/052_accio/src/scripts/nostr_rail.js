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
//   and NIP-42 (an AUTH challenge is answered with a kind-22242 event per
//   wallet, then the subscription and any event refused as auth-required are
//   sent again). No pings: a relay drops an idle socket and the client
//   reconnects, with a capped backoff, while the rail runs.
// - the inbound pipeline, handleWrap(), run in this order, every failure
//   silent: the wrap's shape and size; a wrap already seen this session; the
//   global unwrap budget (a wrap over it is dropped unmarked, so the next
//   catch-up reads it again); the wrap marked seen, synchronously, before
//   anything can wait, so the same wrap from two relays runs once; the unwrap
//   (seal signature, rumor author = seal signer); the rumor's shape; kind 14,
//   content size, not our own; age; a limit per sender; exactly one plain
//   slatepack; then its slate state. A Standard1 is handed to the wallet's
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

			// Set wraps seen this session, unwrap times for the budget, and message times per sender
			this.seenWraps = new Set();
			this.unwrapTimes = [];
			this.senderTimes = new Map();

			// Set pending sends by slate ID
			this.pendingSends = new Map();

			// Set relay clients by URL, and the subscription start
			this.clients = new Map();
			this.since = 0;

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

					// Connect
					self.connect();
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
			this.unwrapTimes = [];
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
		handleWrap(wrap) {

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
			if(NostrProtocol.utf8Length(wrap["content"]) > NostrProtocol.MAXIMUM_WRAP_CONTENT_BYTES) {
				this.seenWraps.add(wrap["id"]);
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
				this.seenWraps.add(wrap["id"]);
				return this.drop("recipient");
			}

			// Check the unwrap budget, shared by every wallet: a wrap over it is left unmarked
			while(this.unwrapTimes["length"] !== 0 && this.unwrapTimes[0] <= now - NostrRail.BUDGET_WINDOW_MILLISECONDS) {
				this.unwrapTimes.shift();
			}
			if(this.unwrapTimes["length"] >= NostrRail.UNWRAP_BUDGET) {
				return this.drop("budget");
			}

			// Mark the wrap seen, then unwrap it: the library checks the seal's signature and that the rumor's author signed the seal
			this.seenWraps.add(wrap["id"]);
			this.unwrapTimes.push(now);
			++this.statistics["unwraps"];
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
			if(NostrProtocol.isWithinAgeWindow(rumor["created_at"], Math.floor(now / 1000)) === false) {
				return this.drop("age");
			}
			if(this.allowSender(rumor["pubkey"], now) === false) {
				return this.drop("sender limit");
			}

			// Check that it holds exactly one plain slatepack
			var slatepack = NostrProtocol.extractSlatepack(rumor["content"]);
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
			return {
				"pendingSend": pendingSend,
				"published": this.sendSlatepack(walletKeyPath, recipientPublicKey, slatepack)
			};
		}

		// Send slatepack
		sendSlatepack(walletKeyPath, recipientPublicKey, slatepack) {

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
				return self.publish(NostrTools.nip59.wrapEvent(NostrProtocol.buildRumorTemplate(slatepack, recipientPublicKey), identity["secretKey"], recipientPublicKey), relays, walletKeyPath);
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
		publishRelayLists() {

			// Set self
			var self = this;

			// Return publishing each wallet's kind-10050 list of our relays to our relays
			var createdAt = Math.floor(Date.now() / 1000);
			return Promise.all(Array.from(this.identities.values()).map(function(identity) {
				return self.publish(NostrTools.finalizeEvent(NostrProtocol.buildRelayListTemplate(self.relays, createdAt), identity["secretKey"]), self.relays, identity["walletKeyPath"]);
			}));
		}

		// Publish
		publish(event, relays, walletKeyPath) {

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
					var client = self.getClient(relay);
					client.publish(event, NostrRail.PUBLISH_TIMEOUT_MILLISECONDS, walletKeyPath).then(function() {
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

		// Held verdict
		static get HELD_VERDICT() {

			// Return held verdict
			return "held";
		}

		// Unwrap budget
		static get UNWRAP_BUDGET() {

			// Return the most unwraps a minute, all wallets together: each is two ECDH and a signature check on the page's thread
			return 120;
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

		// Allow sender
		allowSender(senderPublicKey, now) {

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

			// Send each of our relays the subscription for every wallet's key, or close it if there is none
			var publicKeys = Array.from(this.publicKeys.keys());
			for(var i = 0; i < this.relays["length"]; ++i) {
				var client = this.clients.get(this.relays[i]);
				if(typeof client !== "undefined") {
					if(publicKeys["length"] !== 0) {
						client.subscribe(NostrRail.WRAP_SUBSCRIPTION_ID, NostrProtocol.giftWrapFilter(publicKeys, this.since));
					}
					else {
						client.unsubscribe(NostrRail.WRAP_SUBSCRIPTION_ID);
					}
				}
			}
		}

		// Get client
		getClient(relay) {

			// Return the relay's client, opening one: a relay not in our set gets a transient client, closed once idle
			var client = this.clients.get(relay);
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

			// Answer a relay's NIP-42 challenge once for each wallet's key: every wallet on our relays, which read for all of
			// them, and only the sending wallet on a recipient's relay, which would otherwise learn every npub in this browser
			var createdAt = Math.floor(Date.now() / 1000);
			this.identities.forEach(function(identity) {
				if(walletKeyPaths === NostrRail.ALL_WALLETS || walletKeyPaths.indexOf(identity["walletKeyPath"]) !== -1) {
					client.send(["AUTH", NostrTools.finalizeEvent(NostrProtocol.buildAuthenticationTemplate(client.getUrl(), challenge, createdAt), identity["secretKey"])]);
				}
			});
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

			// The picker closed: a chosen file wins and a held reply is discarded, otherwise the held reply is delivered
			this.picking = false;
			if(fileChosen === true) {
				this.held = NostrPendingSend.NO_REPLY;
			}
			else {
				this.flush();
			}
		}

		// Offer
		offer(slatepack) {

			// The first reply consumes the send; any later one is dropped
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
		constructor(rail, url, transient) {

			// Set rail, URL and if transient (a recipient's relay, closed once idle, never reconnected)
			this.rail = rail;
			this.url = url;
			this.transient = transient;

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
				self.delay = NostrRelay.MINIMUM_RECONNECT_DELAY_MILLISECONDS;
				self.subscriptions.forEach(function(filter, id) {
					self.send(["REQ", id, filter]);
				});
				self.queries.forEach(function(query, id) {
					self.send(["REQ", id, query["filter"]]);
				});
				self.publishes.forEach(function(publish) {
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
						this.rail.handleWrap(message[2]);
					}
					break;

				// The relay's answer to a published event
				case "OK":
					var publish = this.publishes.get(message[1]);
					if(typeof publish !== "undefined") {
						if(message[2] === true) {
							this.endPublish(message[1], true);
						}
						else if(typeof message[3] === "string" && message[3].indexOf("auth-required:") === 0 && publish["authenticationRetried"] === false) {
							publish["authenticationRetried"] = true;
							publish["waitingForAuthentication"] = true;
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
					break;

				// A NIP-42 challenge: authenticate, then send the subscriptions and the refused events again
				case "AUTH":
					if(typeof message[1] === "string" && message[1]["length"] <= NostrRelay.MAXIMUM_CHALLENGE_LENGTH) {
						var walletKeyPaths = NostrRail.ALL_WALLETS;
						if(this.transient === true) {
							walletKeyPaths = Array.from(this.publishes.values()).map(function(publish) {
								return publish["walletKeyPath"];
							});
						}
						this.rail.authenticate(this, message[1], walletKeyPaths);
						this.subscriptions.forEach(function(filter, id) {
							self.send(["REQ", id, filter]);
						});
						this.publishes.forEach(function(publish) {
							if(publish["waitingForAuthentication"] === true) {
								publish["waitingForAuthentication"] = false;
								self.send(["EVENT", publish["event"]]);
							}
						});
					}
					break;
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


// Main function

// Set global object's Nostr rail
globalThis["NostrRail"] = NostrRail;
