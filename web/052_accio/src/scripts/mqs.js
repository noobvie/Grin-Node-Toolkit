// Use strict
"use strict";


// Classes

// MQS class
class Mqs {

	// ACCIO PATCH — what is left of MQS, MimbleWimble Coin's "message queue
	// service" slate transport. Upstream's mqs.js is a WebSocket client that
	// connects to a host named inside a slate URL; none of that is here. Accio
	// is a Grin wallet and receives over Tor and the gateway.
	//
	// Three members stay because code that is unreachable for a Grin wallet still
	// names them: the V2/V3 and compact "Slatepack" slate formats in slate.js
	// (a Grin slate is always V4 — Slate.SUPPORTED_VERSIONS is V4 only, and
	// every slate this wallet builds is V4) and a proof-address length check in
	// api.js. Both codecs throw, so no MQS address is ever produced or accepted.
	//
	// ADDRESS_LENGTH is 52 and stays 52 while it exists. It is wire format, not
	// branding: Slate.compactProofAddress switches on a proof address's LENGTH,
	// and without this case a 52-character address would match nothing and be
	// written as no address at all instead of being rejected. A deletion must
	// never change how a slate is read; the golden fixtures pin the rejection.

	// Public

		// Public key to MQS address
		static publicKeyToMqsAddress(publicKey, isMainnet) {

			// Throw error
			throw "Invalid public key.";
		}

		// MQS address to public key
		static mqsAddressToPublicKey(mqsAddress, isMainnet) {

			// Throw error
			throw "Invalid MQS address.";
		}

		// Address length
		static get ADDRESS_LENGTH() {

			// Return address length
			return 52;
		}
}


// Main function

// Set global object's MQS
globalThis["Mqs"] = Mqs;
