// Use strict
"use strict";


// Classes

// Slate participant class
class SlateParticipant {

	// Public
	
		// Constructor
		constructor(serializedSlateParticipantOrId, slateOrPublicBlindExcess, publicNonce, partialSignature, message, messageSignature) {
		
			// Reset
			this.reset();
			
			// Check if a binary serialized slate participant is provided
			if(serializedSlateParticipantOrId instanceof BitReader === true) {
			
				// Get serialized slate participant
				var serializedSlateParticipant = serializedSlateParticipantOrId;
				
				// Get slate
				var slate = slateOrPublicBlindExcess;
			
				// Unserialize the serialized slate participant
				this.unserialize(serializedSlateParticipant, slate);
			}
			
			// Otherwise check if a serialized slate participant is provided
			else if(Object.isObject(serializedSlateParticipantOrId) === true) {
			
				// Get serialized slate participant
				var serializedSlateParticipant = serializedSlateParticipantOrId;
				
				// Get slate
				var slate = slateOrPublicBlindExcess;
			
				// Unserialize the serialized slate participant
				this.unserialize(serializedSlateParticipant, slate);
			}
			
			// Otherwise check if arguments are provided
			else if(serializedSlateParticipantOrId instanceof BigNumber === true) {
			
				// Get ID
				var id = serializedSlateParticipantOrId;
				
				// Get public blind excess
				var publicBlindExcess = slateOrPublicBlindExcess;
				
				// Set ID to provided ID
				this.id = id;
				
				// Set public blind excess to provided public blind excess
				this.publicBlindExcess = publicBlindExcess;
				
				// Set public nonce to provided public nonce
				this.publicNonce = publicNonce;
				
				// Set partial signature to provided partial signature
				this.partialSignature = partialSignature;
				
				// Set message to provided message
				this.message = message;
				
				// Set message signature to provided message signature
				this.messageSignature = messageSignature;
				
				// Check if a message signature exists
				if(this.getMessageSignature() !== SlateParticipant.NO_MESSAGE_SIGNATURE) {
				
					// Check if message signature failed to be verified
					if(this.verifyMessageSignature() === false) {
					
						// Throw error
						throw "Unsupported participant.";
					}
				}
			}
			
			// Otherwise
			else {
			
				// Throw error
				throw "Unsupported participant.";
			}
		}
		
		// Serialize
		serialize(slateOrVersion, bitWriter) {
		
			// Get slate version
			var slateVersion = (slateOrVersion instanceof Slate === true) ? slateOrVersion.getVersion() : slateOrVersion;
		
			// Check slate's version
			switch((slateVersion instanceof BigNumber === true) ? slateVersion.toFixed() : slateVersion) {
			
				// Version four
				case Slate.VERSION_FOUR.toFixed():
				
					// Check if serializing slate output as binary
					if(typeof bitWriter !== "undefined") {
					
						// Try
						try {
					
							// Write has partial signature
							bitWriter.setBytes([(this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE) ? 1 : 0]);
							
							// Write public blind excess
							bitWriter.setBytes(this.getPublicBlindExcess());
							
							// Write public nonce
							bitWriter.setBytes(this.getPublicNonce());
							
							// Check if partial signature exists
							if(this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE) {
							
								// Check if uncompacting partial signature failed
								var partialSignature = Secp256k1Zkp.uncompactSingleSignerSignature(this.getPartialSignature());
								if(partialSignature === Secp256k1Zkp.OPERATION_FAILED) {
								
									// Throw error
									throw "Unsupported participant.";
								}
								
								// Write partial signature
								bitWriter.setBytes(partialSignature);
							}
						}
						
						// Catch errors
						catch(error) {
						
							// Throw error
							throw "Unsupported participant.";
						}
					}
					
					// Otherwise
					else {
					
						// Create serialized slate participant
						var serializedSlateParticipant = {
						
							// Public blind excess
							"xs": Common.toHexString(this.getPublicBlindExcess()),
							
							// Public nonce
							"nonce": Common.toHexString(this.getPublicNonce())
						};
						
						// Check if partial signature exists
						if(this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE) {
						
							// Set serialized slate participant's partial signature
							serializedSlateParticipant["part"] = Common.toHexString(this.getPartialSignature());
						}
						
						// Return serialized slate participant
						return serializedSlateParticipant;
					}
					
					// Break
					break;
				
				// Default
				default:
				
					// Throw error
					throw "Unsupported slate version.";
			}
		}
		
		// Get ID
		getId() {
		
			// Return ID
			return this.id;
		}
		
		// Get public blind excess
		getPublicBlindExcess() {
		
			// Return public blind excess
			return this.publicBlindExcess;
		}
		
		// Get public nonce
		getPublicNonce() {
		
			// Return public nonce
			return this.publicNonce;
		}
		
		// Get message
		getMessage() {
		
			// Return message
			return this.message;
		}
		
		// Get partial signature
		getPartialSignature() {
		
			// Return partial signature
			return this.partialSignature;
		}
		
		// Set partial signature
		setPartialSignature(partialSignature) {
		
			// Set partial signature
			this.partialSignature = partialSignature;
		}
		
		// Get message signature
		getMessageSignature() {
		
			// Return message signature
			return this.messageSignature;
		}
		
		// Is sender
		isSender() {
		
			// Return if ID is the sender ID
			return this.getId().isEqualTo(SlateParticipant.SENDER_ID) === true;
		}
		
		// Is complete
		isComplete() {
		
			// Return if a partial signature exists
			return this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE;
		}
		
		// Is equal to
		isEqualTo(slateParticipant) {
		
			// Check if IDs aren't equal
			if(this.getId().isEqualTo(slateParticipant.getId()) === false)
			
				// Return false
				return false;
			
			// Check if public blind excesses aren't equal
			if(Common.arraysAreEqual(this.getPublicBlindExcess(), slateParticipant.getPublicBlindExcess()) === false)
			
				// Return false
				return false;
			
			// Check if public blind nonces aren't equal
			if(Common.arraysAreEqual(this.getPublicNonce(), slateParticipant.getPublicNonce()) === false)
			
				// Return false
				return false;
			
			// Check if messages aren't equal
			if(this.getMessage() !== slateParticipant.getMessage())
			
				// Return false
				return false;
			
			// Check if partial signatures aren't equal
			if((this.getPartialSignature() === SlateParticipant.NO_PARTIAL_SIGNATURE && slateParticipant.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE) || (this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE && slateParticipant.getPartialSignature() === SlateParticipant.NO_PARTIAL_SIGNATURE) || (this.getPartialSignature() !== SlateParticipant.NO_PARTIAL_SIGNATURE && Common.arraysAreEqual(this.getPartialSignature(), slateParticipant.getPartialSignature()) === false))
			
				// Return false
				return false;
			
			// Check if message signatures aren't equal
			if((this.getMessageSignature() === SlateParticipant.NO_MESSAGE_SIGNATURE && slateParticipant.getMessageSignature() !== SlateParticipant.NO_MESSAGE_SIGNATURE) || (this.getMessageSignature() !== SlateParticipant.NO_MESSAGE_SIGNATURE && slateParticipant.getMessageSignature() === SlateParticipant.NO_MESSAGE_SIGNATURE) || (this.getMessageSignature() !== SlateParticipant.NO_MESSAGE_SIGNATURE && Common.arraysAreEqual(this.getMessageSignature(), slateParticipant.getMessageSignature()) === false))
			
				// Return false
				return false;
			
			// Return true
			return true;
		}
		
		// Sender ID
		static get SENDER_ID() {
		
			// Return sender ID
			return new BigNumber(0);
		}
		
		// No message
		static get NO_MESSAGE() {
		
			// Return no message
			return null;
		}
		
		// No message signature
		static get NO_MESSAGE_SIGNATURE() {
		
			// Return no message signature
			return null;
		}
	
	// Private
	
		// Reset
		reset() {
		
			// Set ID to sender
			this.id = SlateParticipant.SENDER_ID;
			
			// Set message to no message
			this.message = SlateParticipant.NO_MESSAGE;
			
			// Set partial signature to no partial signature
			this.partialSignature = SlateParticipant.NO_PARTIAL_SIGNATURE;
			
			// Set message signature to no message signature
			this.messageSignature = SlateParticipant.NO_MESSAGE_SIGNATURE;
		}
		
		// Unserialize
		unserialize(serializedSlateParticipant, slate) {
		
			// Check slate's version
			switch((slate.getVersion() instanceof BigNumber === true) ? slate.getVersion().toFixed() : slate.getVersion()) {
			
				// Version four
				case Slate.VERSION_FOUR.toFixed():
				
					// Set ID to serialized slate participant's ID
					this.id = new BigNumber(slate.getParticipants()["length"]);
					
					// Check if serialized slate participant's ID isn't supported
					if(this.getId().isLessThan(SlateParticipant.SENDER_ID) === true) {
					
						// Throw error
						throw "Unsupported participant.";
					}
					
					// Check if serialized slate participant is binary
					if(serializedSlateParticipant instanceof BitReader === true) {
					
						// Get bit reader
						var bitReader = serializedSlateParticipant;
						
						// Try
						try {
						
							// Get if serialized slate participant has a partial signature
							var hasPartialSignature = bitReader.getBytes(1)[0] !== 0;
							
							// Check if serialized slate participant's public blind excess isn't supported
							var publicBlindExcess = bitReader.getBytes(Crypto.SECP256K1_PUBLIC_KEY_LENGTH);
							if(Secp256k1Zkp.isValidPublicKey(publicBlindExcess) !== true) {
							
								// Throw error
								throw "Unsupported participant.";
							}
							
							// Set public blind excess to serialized slate participant's public blind excess
							this.publicBlindExcess = Secp256k1Zkp.publicKeyFromData(publicBlindExcess);
							
							// Check if public blind excess isn't a valid public key
							if(this.getPublicBlindExcess() === Secp256k1Zkp.OPERATION_FAILED) {
							
								// Throw error
								throw "Unsupported participant.";
							}
							
							// Check if serialized slate participant's public nonce isn't supported
							var publicNonce = bitReader.getBytes(Crypto.SECP256K1_PUBLIC_KEY_LENGTH);
							if(Secp256k1Zkp.isValidPublicKey(publicNonce) !== true) {
							
								// Throw error
								throw "Unsupported participant.";
							}
							
							// Set public nonce to serialized slate participant's public nonce
							this.publicNonce = Secp256k1Zkp.publicKeyFromData(publicNonce);
							
							// Check if public nonce isn't a valid public key
							if(this.getPublicNonce() === Secp256k1Zkp.OPERATION_FAILED) {
							
								// Throw error
								throw "Unsupported participant.";
							}
							
							// Check if serialized slate participant has a partial signature
							if(hasPartialSignature === true) {
							
								// Set partial signature to serialize slate participant's partial signature
								this.partialSignature = Secp256k1Zkp.compactSingleSignerSignature(bitReader.getBytes(Crypto.SINGLE_SIGNER_SIGNATURE_LENGTH));
								
								// Check if partial signature isn't a valid single-signer signature
								if(this.getPartialSignature() === Secp256k1Zkp.OPERATION_FAILED || Secp256k1Zkp.isValidSingleSignerSignature(this.getPartialSignature()) !== true) {
								
									// Throw error
									throw "Unsupported participant.";
								}
							}
						}
						
						// Catch errors
						catch(error) {
						
							// Throw error
							throw "Unsupported participant.";
						}
					}
					
					// Otherwise
					else {
						
						// Check if serialized slate participant's public blind excess isn't supported
						if("xs" in serializedSlateParticipant === false || Common.isHexString(serializedSlateParticipant["xs"]) === false || Secp256k1Zkp.isValidPublicKey(Common.fromHexString(serializedSlateParticipant["xs"])) !== true) {
						
							// Throw error
							throw "Unsupported participant.";
						}
					
						// Set public blind excess to serialized slate participant's public blind excess
						this.publicBlindExcess = Secp256k1Zkp.publicKeyFromData(Common.fromHexString(serializedSlateParticipant["xs"]));
						
						// Check if public blind excess isn't a valid public key
						if(this.getPublicBlindExcess() === Secp256k1Zkp.OPERATION_FAILED) {
						
							// Throw error
							throw "Unsupported participant.";
						}
						
						// Check if serialized slate participant's public nonce isn't supported
						if("nonce" in serializedSlateParticipant === false || Common.isHexString(serializedSlateParticipant["nonce"]) === false || Secp256k1Zkp.isValidPublicKey(Common.fromHexString(serializedSlateParticipant["nonce"])) !== true) {
						
							// Throw error
							throw "Unsupported participant.";
						}
					
						// Set public nonce to serialized slate participant's public nonce
						this.publicNonce = Secp256k1Zkp.publicKeyFromData(Common.fromHexString(serializedSlateParticipant["nonce"]));
						
						// Check if public nonce isn't a valid public key
						if(this.getPublicNonce() === Secp256k1Zkp.OPERATION_FAILED) {
						
							// Throw error
							throw "Unsupported participant.";
						}
						
						// Check if serialized slate participant's partial signature isn't supported
						if("part" in serializedSlateParticipant === true && serializedSlateParticipant["part"] !== null && (Common.isHexString(serializedSlateParticipant["part"]) === false || Secp256k1Zkp.isValidSingleSignerSignature(Common.fromHexString(serializedSlateParticipant["part"])) !== true)) {
						
							// Throw error
							throw "Unsupported participant.";
						}
						
						// Set partial signature to serialized slate participant's partial signature
						this.partialSignature = ("part" in serializedSlateParticipant === true && serializedSlateParticipant["part"] !== null) ? Secp256k1Zkp.singleSignerSignatureFromData(Common.fromHexString(serializedSlateParticipant["part"])) : SlateParticipant.NO_PARTIAL_SIGNATURE;
						
						// Check if partial signature isn't a valid signature
						if("part" in serializedSlateParticipant === true && serializedSlateParticipant["part"] !== null && this.getPartialSignature() === Secp256k1Zkp.OPERATION_FAILED) {
						
							// Throw error
							throw "Unsupported participant.";
						}
					}
				
					// Break
					break;
				
				// Default
				default:
				
					// Throw error
					throw "Unsupported participant.";
			}
			
			// Check if a message signature exists
			if(this.getMessageSignature() !== SlateParticipant.NO_MESSAGE_SIGNATURE) {
			
				// Check if message signature failed to be verified
				if(this.verifyMessageSignature() === false) {
				
					// Throw error
					throw "Unsupported participant.";
				}
			}
		}
		
		// Verify message signature
		verifyMessageSignature() {
		
			// Get message's hash
			var messageHash = Blake2b.compute(Crypto.SINGLE_SIGNER_MESSAGE_LENGTH, (new TextEncoder()).encode(this.getMessage()), new Uint8Array([]));
			
			// Check if getting message's hash failed
			if(messageHash === Blake2b.OPERATION_FAILED) {
			
				// Return false
				return false;
			}
			
			// Return if message signature verifies the message
			return Secp256k1Zkp.verifySingleSignerSignature(this.getMessageSignature(), messageHash, Secp256k1Zkp.NO_PUBLIC_NONCE, this.getPublicBlindExcess(), this.getPublicBlindExcess(), false) === true;
		}
		
		// No partial signature
		static get NO_PARTIAL_SIGNATURE() {
		
			// Return no partial signature
			return null;
		}
}


// Main function

// Set global object's slate participant
globalThis["SlateParticipant"] = SlateParticipant;
