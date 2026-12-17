// Use strict
"use strict";


// The Goblin payment-message protocol, version 1, over NIP-17, and every check
// on a Nostr message that needs no socket: building the rumor, taking the one
// slatepack out of it, the rumor's shape and age, the slatepack's mode, state
// and slate id, a recipient typed into the send screen, a NIP-05 answer, a
// relay list. Pure: no DOM, no socket, no state, no clock of its own. It reads
// one wallet global, Base58 (the slatepack checksum, the same code the
// wallet's Slatepack decoder uses); a caller that needs a NostrTools function
// passes it in. nostr_rail.js is its only caller in the page; build/test loads
// it in node:vm.
//
// The wire format is Goblin's (2ro/goblin, src/nostr/protocol.rs at bc62dd68):
// a kind-14 rumor whose content is PREAMBLE, a blank line and the slatepack
// armor, tagged ["p", recipient] and ["goblin", "1"], sealed (kind 13) and
// gift-wrapped (kind 1059) with NIP-44 v2 by NIP-59. Goblin measures every
// size with Rust's len(), which counts UTF-8 bytes, so these checks do too: a
// UTF-16 .length would let multi-byte text through at up to three times the
// cap.
//
// Goblin sends only plain (mode 0) slatepacks over Nostr and refuses any
// other; the wallet's decoder cannot read an encrypted Grin slatepack either.
// So a slatepack whose mode is not 0 is refused here, before the wallet sees
// it.


// Classes

// Nostr protocol class
class NostrProtocol {

	// Public

		// UTF-8 length
		static utf8Length(text) {

			// Return the number of bytes text takes as UTF-8
			return (new TextEncoder()).encode(text)["length"];
		}

		// Is hex public key
		static isHexPublicKey(value) {

			// Return if value is 32 bytes as lower-case hex, the only form a Nostr public key takes in an event
			return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value) === true;
		}

		// Build content
		static buildContent(slatepack) {

			// Return Goblin's layout: the preamble, a blank line, the armor
			return NostrProtocol.PREAMBLE + "\n\n" + slatepack.trim();
		}

		// Build rumor template
		static buildRumorTemplate(slatepack, recipientPublicKey) {

			// Return the rumor before NIP-59 adds its author and time: no subject, the armor is the whole message
			return {

				// Kind
				"kind": NostrProtocol.RUMOR_KIND,

				// Content
				"content": NostrProtocol.buildContent(slatepack),

				// Tags
				"tags": [

					// Recipient
					["p", recipientPublicKey],

					// Protocol version
					[NostrProtocol.GOBLIN_TAG, NostrProtocol.PROTOCOL_VERSION]
				]
			};
		}

		// Extract slatepack
		static extractSlatepack(content) {

			// Check if content isn't text or is too long
			if(typeof content !== "string" || NostrProtocol.utf8Length(content) > NostrProtocol.MAXIMUM_RUMOR_CONTENT_BYTES) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Find every armor block, each the shortest one from a header to the next footer
			var matches = content.match(/BEGINSLATEPACK\.[\s\S]*?ENDSLATEPACK\./gu);

			// Check if there isn't exactly one: none is no payment, two are ambiguous
			if(matches === null || matches["length"] !== 1) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Get the armor
			var slatepack = matches[0].trim();

			// Check if the armor is too long
			if(NostrProtocol.utf8Length(slatepack) > NostrProtocol.MAXIMUM_SLATEPACK_BYTES) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Return the armor
			return slatepack;
		}

		// Read slatepack
		static readSlatepack(slatepack) {

			// Read the header of a binary Grin slatepack the way Slatepack.decodeSlatepack does and return its mode, and
			// for a plain one the slate's state and the 16 bytes of its ID as lower-case hex. Return no slatepack where
			// the decoder would refuse it. This only routes a message: the wallet still parses and checks the whole slate.
			if(typeof slatepack !== "string") {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Get the armor's three components, each ending at a period
			var headerEnd = slatepack.indexOf(".");
			var payloadEnd = (headerEnd === -1) ? -1 : slatepack.indexOf(".", headerEnd + 1);
			var footerEnd = (payloadEnd === -1) ? -1 : slatepack.indexOf(".", payloadEnd + 1);

			// Check if a component is missing or the header or footer is wrong
			if(footerEnd === -1 || /^[>\n\r\t ]*BEGINSLATEPACK[>\n\r\t ]*$/u.test(slatepack.substring(0, headerEnd)) === false || /^[>\n\r\t ]*ENDSLATEPACK[>\n\r\t ]*$/u.test(slatepack.substring(payloadEnd + 1, footerEnd)) === false) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Decode the payload without its whitespace
			try {
				var decoded = Base58.decode(slatepack.substring(headerEnd + 1, payloadEnd).replace(/[>\n\r\t ]/gu, ""));
			}

			// Catch errors
			catch(error) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Check if the decoded payload can't hold a checksum
			if(decoded["length"] < Base58.CHECKSUM_LENGTH) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Check if the checksum is wrong
			var data = decoded.subarray(Base58.CHECKSUM_LENGTH);
			var checksum = Base58.getChecksum(data);
			for(var i = 0; i < Base58.CHECKSUM_LENGTH; ++i) {
				if(decoded[i] !== checksum[i]) {

					// Return no slatepack
					return NostrProtocol.NO_SLATEPACK;
				}
			}

			// Check if data can't hold the version, mode, flags and optional fields length
			if(data["length"] < NostrProtocol.SLATEPACK_HEADER_LENGTH) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Get the mode
			var mode = data[NostrProtocol.SLATEPACK_MODE_OFFSET];

			// Check if the slatepack isn't plain: its slate can't be read without decrypting it
			if(mode !== NostrProtocol.PLAIN_TEXT_MODE) {

				// Return the mode alone
				return {
					"mode": mode,
					"state": NostrProtocol.NO_STATE,
					"id": NostrProtocol.NO_ID
				};
			}

			// Get the optional fields length, then check that the payload length after them is the rest of the data
			var optionalFieldsLength = ((data[5] << 24) >>> 0) + (data[6] << 16) + (data[7] << 8) + data[8];
			var slateStart = NostrProtocol.SLATEPACK_HEADER_LENGTH + optionalFieldsLength + NostrProtocol.UINT64_LENGTH;
			if(data["length"] < slateStart) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}
			var length = 0;
			for(var j = slateStart - NostrProtocol.UINT64_LENGTH; j < slateStart; ++j) {
				length = length * 256 + data[j];
			}
			if(length === 0 || length !== data["length"] - slateStart) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Check if the slate can't hold its version, block header version, ID and state, or isn't version 4
			var slate = data.subarray(slateStart);
			if(slate["length"] < NostrProtocol.SLATE_STATE_OFFSET + 1 || slate[0] !== 0 || slate[1] !== NostrProtocol.SLATE_VERSION) {

				// Return no slatepack
				return NostrProtocol.NO_SLATEPACK;
			}

			// Return the mode, the state and the ID
			var id = "";
			for(var k = NostrProtocol.SLATE_ID_OFFSET; k < NostrProtocol.SLATE_STATE_OFFSET; ++k) {
				id += ((slate[k] < 16) ? "0" : "") + slate[k].toString(16);
			}
			return {
				"mode": mode,
				"state": slate[NostrProtocol.SLATE_STATE_OFFSET],
				"id": id
			};
		}

		// Check rumor shape
		static checkRumorShape(rumor) {

			// NIP-59's unwrap checks no rumor field but its author, and the rumor is JSON a stranger wrote. Return if each
			// field the rail reads has the type it assumes: a created_at that is a string would compare as a number.
			return typeof rumor === "object" && rumor !== null && Array.isArray(rumor) === false &&
				Number.isSafeInteger(rumor["kind"]) === true &&
				Number.isSafeInteger(rumor["created_at"]) === true &&
				typeof rumor["content"] === "string" &&
				Array.isArray(rumor["tags"]) === true && rumor["tags"].every(function(tag) {
					return Array.isArray(tag) === true && tag.every(function(value) {
						return typeof value === "string";
					});
				}) === true &&
				NostrProtocol.isHexPublicKey(rumor["pubkey"]) === true;
		}

		// Is within age window
		static isWithinAgeWindow(createdAt, nowSeconds) {

			// Goblin expires a payment it sent after 24 hours, so an older one can only make a transaction that never
			// confirms. Return if created at is a whole number of seconds from 24 hours ago to 10 minutes ahead.
			return Number.isSafeInteger(createdAt) === true && createdAt >= nowSeconds - NostrProtocol.MAXIMUM_RUMOR_AGE_SECONDS && createdAt <= nowSeconds + NostrProtocol.MAXIMUM_RUMOR_FUTURE_SECONDS;
		}

		// Parse destination
		static parseDestination(text, decodeNip19) {

			// Read what was typed as a send's recipient while the rail is on. An npub, an nprofile (what Goblin copies and
			// shows as a QR code), either after "nostr:" (NIP-21), or a NIP-05 name with its domain, is a Nostr
			// destination. A bare name is refused, since a default domain could pay a stranger. A Grin address, a URL or
			// anything else keeps the meaning it has without the rail.
			var value = (typeof text === "string") ? text.trim() : "";
			var isNostrUri = /^nostr:/iu.test(value);
			if(isNostrUri === true) {
				value = value.substring(NostrProtocol.NOSTR_URI_PREFIX["length"]);
			}
			var lowerCase = value.toLowerCase();

			// Check if a secret key is anywhere in it, before it can be read as a name or a URL: it must reach no server and
			// no message. A copied key can hold a line break, a space or a character nobody sees.
			if(/n(?:sec|cryptsec)1[02-9ac-hj-np-z]{20,}/u.test(lowerCase.replace(/[\s\u00AD\u200B-\u200F\u2060\uFEFF]/gu, "")) === true) {

				// Return refused
				return {
					"type": NostrProtocol.REFUSED_DESTINATION,
					"reason": NostrProtocol.BAD_NAME_REASON
				};
			}

			// Check if nprofile
			if(/^nprofile1[^@]*$/u.test(lowerCase) === true) {

				// Decode it, unless the case is mixed, which bech32 forbids
				try {
					var profile = (value === lowerCase || value === value.toUpperCase()) ? decodeNip19(lowerCase) : null;
				}

				// Catch errors
				catch(error) {
					var profile = null;
				}

				// Check if it's an nprofile of a 32-byte key
				if(typeof profile === "object" && profile !== null && profile["type"] === "nprofile" && typeof profile["data"] === "object" && profile["data"] !== null && NostrProtocol.isHexPublicKey(profile["data"]["pubkey"]) === true) {

					// Return the public key alone: nobody signed the relays an nprofile names, and the recipient's
					// own signed list is read when sending
					return {
						"type": NostrProtocol.NPUB_DESTINATION,
						"publicKey": profile["data"]["pubkey"]
					};
				}

				// Return refused
				return {
					"type": NostrProtocol.REFUSED_DESTINATION,
					"reason": NostrProtocol.BAD_NAME_REASON
				};
			}

			// Check if npub
			if(lowerCase.indexOf(NostrProtocol.NPUB_PREFIX) === 0) {

				// Check if the case is mixed, which bech32 forbids
				if(value !== lowerCase && value !== value.toUpperCase()) {

					// Return refused
					return {
						"type": NostrProtocol.REFUSED_DESTINATION,
						"reason": NostrProtocol.BAD_NPUB_REASON
					};
				}

				// Decode it
				try {
					var decoded = decodeNip19(lowerCase);
				}

				// Catch errors
				catch(error) {
					var decoded = null;
				}

				// Check if it's an npub of a 32-byte key
				if(typeof decoded === "object" && decoded !== null && decoded["type"] === "npub" && NostrProtocol.isHexPublicKey(decoded["data"]) === true) {

					// Return the public key
					return {
						"type": NostrProtocol.NPUB_DESTINATION,
						"publicKey": decoded["data"]
					};
				}

				// Return refused
				return {
					"type": NostrProtocol.REFUSED_DESTINATION,
					"reason": NostrProtocol.BAD_NPUB_REASON
				};
			}

			// Check if anything else after "nostr:", or another Nostr entity, which names no one to pay
			if(isNostrUri === true || /^(?:note|nevent|naddr|nrelay)1[02-9ac-hj-np-z]{20,}$/u.test(lowerCase) === true) {

				// Return refused
				return {
					"type": NostrProtocol.REFUSED_DESTINATION,
					"reason": NostrProtocol.BAD_NAME_REASON
				};
			}

			// Check if empty, a Grin slatepack address, or a URL with a scheme
			if(lowerCase["length"] === 0 || /^t?grin1/u.test(lowerCase) === true || /^[a-z][a-z0-9+.-]*:/u.test(lowerCase) === true) {

				// Return other
				return {
					"type": NostrProtocol.OTHER_DESTINATION
				};
			}

			// Check if it has an at sign
			if(lowerCase.indexOf("@") !== -1) {

				// Check if it's a NIP-05 local part, an at sign and a domain of two labels or more ending in letters
				var match = lowerCase.match(/^([a-z0-9._-]+)@((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?)$/u);
				if(match === null || match[2]["length"] > NostrProtocol.MAXIMUM_DOMAIN_LENGTH) {

					// Return refused
					return {
						"type": NostrProtocol.REFUSED_DESTINATION,
						"reason": NostrProtocol.BAD_NAME_REASON
					};
				}

				// Return the name
				return {
					"type": NostrProtocol.NIP05_DESTINATION,
					"name": match[1],
					"domain": match[2],
					"address": match[1] + "@" + match[2]
				};
			}

			// Check if it's a bare name: no domain, no at sign
			if(/^[a-z0-9._-]+$/u.test(lowerCase) === true && lowerCase.indexOf(".") === -1) {

				// Return refused
				return {
					"type": NostrProtocol.REFUSED_DESTINATION,
					"reason": NostrProtocol.BARE_NAME_REASON
				};
			}

			// Return other: a bare domain is never read as the "_" name at that domain
			return {
				"type": NostrProtocol.OTHER_DESTINATION
			};
		}

		// Check NIP-05 answer
		static checkNip05Answer(answer) {

			// A NIP-05 server's JSON names the key, and a lookup of "__proto__" in it finds Object.prototype. Return the
			// key only if it's a 64-character lower-case hex string.
			if(typeof answer === "object" && answer !== null && Object.prototype.hasOwnProperty.call(answer, "pubkey") === true && NostrProtocol.isHexPublicKey(answer["pubkey"]) === true) {

				// Return the key
				return answer["pubkey"];
			}

			// Return no public key
			return NostrProtocol.NO_PUBLIC_KEY;
		}

		// Filter relay URLs
		static filterRelayUrls(urls) {

			// Keep at most three relays, each a wss:// URL to a host name: no IP literal, no localhost, no .local name,
			// no user name or password. A list a stranger published can only point the rail at public relays.
			var result = [];
			if(Array.isArray(urls) === false) {
				return result;
			}
			for(var i = 0; i < urls["length"] && result["length"] < NostrProtocol.MAXIMUM_RELAYS; ++i) {
				if(typeof urls[i] !== "string" || urls[i]["length"] > NostrProtocol.MAXIMUM_RELAY_URL_LENGTH) {
					continue;
				}
				try {
					var url = new URL(urls[i].trim());
				}
				catch(error) {
					continue;
				}
				var hostname = url["hostname"].toLowerCase();
				if(url["protocol"] !== "wss:" || url["username"] !== "" || url["password"] !== "" ||
					hostname.indexOf(".") === -1 || hostname.indexOf(":") !== -1 || hostname.indexOf("[") !== -1 ||
					/^[0-9.]+$/u.test(hostname) === true ||
					hostname === "localhost" || /\.(?:localhost|local)$/u.test(hostname) === true) {
					continue;
				}
				// Written the way Goblin writes a relay: no trailing slash on a bare host, no fragment
				var normalized = url["protocol"] + "//" + url["host"].toLowerCase() + ((url["pathname"] === "/") ? "" : url["pathname"]) + url["search"];
				if(result.indexOf(normalized) === -1) {
					result.push(normalized);
				}
			}
			return result;
		}

		// Pick relay list
		static pickRelayList(events, recipientPublicKey, verifyEvent) {

			// Of the kind-10050 events a relay returned, take the newest one the recipient signed, and its relays,
			// filtered. Return no relays if there is none: the sender's own relays are used then, and always added.
			var newest = null;
			if(Array.isArray(events) === true) {
				for(var i = 0; i < events["length"]; ++i) {
					var event = events[i];
					if(typeof event !== "object" || event === null || event["kind"] !== NostrProtocol.DM_RELAY_LIST_KIND || event["pubkey"] !== recipientPublicKey ||
						Number.isSafeInteger(event["created_at"]) === false || Array.isArray(event["tags"]) === false) {
						continue;
					}
					if(newest !== null && (event["created_at"] < newest["created_at"] || event["created_at"] === newest["created_at"] && String(event["id"]) <= String(newest["id"]))) {
						continue;
					}
					try {
						var verified = verifyEvent(event) === true;
					}
					catch(error) {
						var verified = false;
					}
					if(verified === true) {
						newest = event;
					}
				}
			}
			if(newest === null) {
				return [];
			}
			return NostrProtocol.filterRelayUrls(newest["tags"].filter(function(tag) {
				return Array.isArray(tag) === true && tag[0] === "relay" && typeof tag[1] === "string";
			}).map(function(tag) {
				return tag[1];
			}));
		}

		// Union relays
		static unionRelays(first, second) {

			// Return first then the relays of second not in it, each list filtered
			var result = NostrProtocol.filterRelayUrls(first);
			var others = NostrProtocol.filterRelayUrls(second);
			for(var i = 0; i < others["length"]; ++i) {
				if(result.indexOf(others[i]) === -1) {
					result.push(others[i]);
				}
			}
			return result;
		}

		// Build relay list template
		static buildRelayListTemplate(relays, createdAt) {

			// Return the NIP-17 kind-10050 list of the relays a wallet reads its messages from, with no encryption tag,
			// so Goblin writes NIP-44 v2 to it
			return {
				"kind": NostrProtocol.DM_RELAY_LIST_KIND,
				"created_at": createdAt,
				"tags": relays.map(function(relay) {
					return ["relay", relay];
				}),
				"content": ""
			};
		}

		// Build authentication template
		static buildAuthenticationTemplate(relay, challenge, createdAt) {

			// Return the NIP-42 kind-22242 answer to a relay's challenge
			return {
				"kind": NostrProtocol.CLIENT_AUTHENTICATION_KIND,
				"created_at": createdAt,
				"tags": [
					["relay", relay],
					["challenge", challenge]
				],
				"content": ""
			};
		}

		// Gift wrap filter
		static giftWrapFilter(publicKeys, since) {

			// Return the subscription filter for the gift wraps addressed to the public keys since a time
			return {
				"kinds": [NostrProtocol.GIFT_WRAP_KIND],
				"#p": publicKeys.slice(),
				"since": since
			};
		}

		// Relay list filter
		static relayListFilter(publicKey) {

			// Return the subscription filter for a public key's kind-10050 lists
			return {
				"kinds": [NostrProtocol.DM_RELAY_LIST_KIND],
				"authors": [publicKey]
			};
		}

		// Parse relay message
		static parseRelayMessage(text) {

			// Return a relay's NIP-01 message as an array whose first element is its type, or no message
			if(typeof text !== "string" || text["length"] > NostrProtocol.MAXIMUM_RELAY_MESSAGE_LENGTH) {
				return NostrProtocol.NO_MESSAGE;
			}
			try {
				var message = JSON.parse(text);
			}
			catch(error) {
				return NostrProtocol.NO_MESSAGE;
			}
			if(Array.isArray(message) === false || message["length"] === 0 || typeof message[0] !== "string") {
				return NostrProtocol.NO_MESSAGE;
			}
			return message;
		}

		// Preamble
		static get PREAMBLE() {

			// Return Goblin's PREAMBLE (src/nostr/protocol.rs:46-47 at bc62dd68), byte for byte: the dash is U+2014
			return "[Goblin] GRIN payment message — open in Goblin (https://goblin.st) to process.";
		}

		// Goblin tag
		static get GOBLIN_TAG() {

			// Return Goblin tag
			return "goblin";
		}

		// Protocol version
		static get PROTOCOL_VERSION() {

			// Return protocol version
			return "1";
		}

		// Rumor kind
		static get RUMOR_KIND() {

			// Return rumor kind (NIP-17 chat message)
			return 14;
		}

		// Seal kind
		static get SEAL_KIND() {

			// Return seal kind (NIP-59)
			return 13;
		}

		// Gift wrap kind
		static get GIFT_WRAP_KIND() {

			// Return gift wrap kind (NIP-59)
			return 1059;
		}

		// DM relay list kind
		static get DM_RELAY_LIST_KIND() {

			// Return DM relay list kind (NIP-17)
			return 10050;
		}

		// Client authentication kind
		static get CLIENT_AUTHENTICATION_KIND() {

			// Return client authentication kind (NIP-42)
			return 22242;
		}

		// Maximum wrap content bytes
		static get MAXIMUM_WRAP_CONTENT_BYTES() {

			// Return Goblin's MAX_WRAP_CONTENT
			return 64 * 1024;
		}

		// Maximum rumor content bytes
		static get MAXIMUM_RUMOR_CONTENT_BYTES() {

			// Return Goblin's MAX_RUMOR_CONTENT
			return 32 * 1024;
		}

		// Maximum slatepack bytes
		static get MAXIMUM_SLATEPACK_BYTES() {

			// Return Goblin's MAX_SLATEPACK
			return 30 * 1024;
		}

		// Maximum relay message length
		static get MAXIMUM_RELAY_MESSAGE_LENGTH() {

			// Return the longest relay message read: a gift wrap at its cap, as JSON, with room for the rest of the event
			return 2 * NostrProtocol.MAXIMUM_WRAP_CONTENT_BYTES;
		}

		// Maximum rumor age seconds
		static get MAXIMUM_RUMOR_AGE_SECONDS() {

			// Return 24 hours, Goblin's pending-transaction expiry
			return 24 * 60 * 60;
		}

		// Maximum rumor future seconds
		static get MAXIMUM_RUMOR_FUTURE_SECONDS() {

			// Return 10 minutes of clock skew
			return 10 * 60;
		}

		// Maximum relays
		static get MAXIMUM_RELAYS() {

			// Return the most relays a list holds (NIP-17's guidance, Goblin's MAX_DM_RELAYS)
			return 3;
		}

		// Maximum relay URL length
		static get MAXIMUM_RELAY_URL_LENGTH() {

			// Return maximum relay URL length
			return 256;
		}

		// Maximum domain length
		static get MAXIMUM_DOMAIN_LENGTH() {

			// Return the longest DNS name
			return 253;
		}

		// Default relays
		static get DEFAULT_RELAYS() {

			// Return Goblin's DEFAULT_RELAYS (src/nostr/relays.rs at bc62dd68), the Floonet relay first: every Goblin
			// wallet reads it, so it is where two wallets with default settings meet
			return [
				"wss://relay.floonet.dev",
				"wss://relay.nostr.net",
				"wss://offchain.pub"
			];
		}

		// Plain text mode
		static get PLAIN_TEXT_MODE() {

			// Return plain text mode
			return 0;
		}

		// Standard one state
		static get STANDARD_ONE_STATE() {

			// Return standard one state (a payment sent, the receiver's turn)
			return 1;
		}

		// Standard two state
		static get STANDARD_TWO_STATE() {

			// Return standard two state (a payment received, the sender's turn)
			return 2;
		}

		// No state
		static get NO_STATE() {

			// Return no state
			return null;
		}

		// No ID
		static get NO_ID() {

			// Return no ID
			return null;
		}

		// No slatepack
		static get NO_SLATEPACK() {

			// Return no slatepack
			return null;
		}

		// No public key
		static get NO_PUBLIC_KEY() {

			// Return no public key
			return null;
		}

		// No message
		static get NO_MESSAGE() {

			// Return no message
			return null;
		}

		// Nostr URI prefix
		static get NOSTR_URI_PREFIX() {

			// Return Nostr URI prefix (NIP-21)
			return "nostr:";
		}

		// Npub prefix
		static get NPUB_PREFIX() {

			// Return npub prefix
			return "npub1";
		}

		// Npub destination
		static get NPUB_DESTINATION() {

			// Return npub destination
			return "npub";
		}

		// NIP-05 destination
		static get NIP05_DESTINATION() {

			// Return NIP-05 destination
			return "nip05";
		}

		// Refused destination
		static get REFUSED_DESTINATION() {

			// Return refused destination
			return "refused";
		}

		// Other destination
		static get OTHER_DESTINATION() {

			// Return other destination
			return "other";
		}

		// Bad npub reason
		static get BAD_NPUB_REASON() {

			// Return bad npub reason
			return "npub";
		}

		// Bad name reason
		static get BAD_NAME_REASON() {

			// Return bad name reason
			return "name";
		}

		// Bare name reason
		static get BARE_NAME_REASON() {

			// Return bare name reason
			return "bare name";
		}

	// Private

		// Slatepack header length
		static get SLATEPACK_HEADER_LENGTH() {

			// Return the bytes before a binary slatepack's optional fields: version (2), mode (1), flags (2), their length (4)
			return 9;
		}

		// Slatepack mode offset
		static get SLATEPACK_MODE_OFFSET() {

			// Return slatepack mode offset
			return 2;
		}

		// Uint64 length
		static get UINT64_LENGTH() {

			// Return uint64 length
			return 8;
		}

		// Slate version
		static get SLATE_VERSION() {

			// Return the only slate version the wallet reads
			return 4;
		}

		// Slate ID offset
		static get SLATE_ID_OFFSET() {

			// Return the offset of a binary slate's 16-byte ID, after its version and block header version
			return 4;
		}

		// Slate state offset
		static get SLATE_STATE_OFFSET() {

			// Return the offset of a binary slate's state byte, after its ID
			return 20;
		}
}


// Main function

// Set global object's Nostr protocol
globalThis["NostrProtocol"] = NostrProtocol;
