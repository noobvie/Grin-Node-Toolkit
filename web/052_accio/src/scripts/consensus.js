// Use strict
"use strict";


// Classes

// Consensus class
class Consensus {

	// Public
	
		// Initialize
		static initialize() {
		
			// Update saved wallet type and network type
			Consensus.getWalletType();
			Consensus.getNetworkType();
		}
	
		// Get wallet type
		static getWalletType() {

			// ACCIO PATCH — Accio is a Grin wallet, and only a Grin wallet.
			//
			// Nothing else is consulted, so local storage, the "Override Wallet
			// Type" URL parameter and a stale saved value from an earlier visit
			// can none of them change it. Every wallet and transaction record
			// stores this value and the wallet loader selects records by it,
			// so it must stay GRIN_WALLET_TYPE (1).
			// Set consensus's wallet type, which web workers and anything
			// reading the cached property still expect to be populated
			Consensus.walletType = Consensus.GRIN_WALLET_TYPE;

			// Return consensus's wallet type
			return Consensus.walletType;
		}
		
		// Get network type
		static getNetworkType() {
		
			// Check if consensus's network type doesn't exist and common exists
			if(typeof Consensus.networkType === "undefined" && typeof Common !== "undefined") {
			
				// Check if not not a web worker and local storage is usable
				if((typeof self === "undefined" || typeof WorkerGlobalScope === "undefined" || self instanceof WorkerGlobalScope === false) && typeof localStorage !== "undefined") {
		
					// Get the saved network type
					var networkType = localStorage.getItem(Consensus.NETWORK_TYPE_LOCAL_STORAGE_NAME);
					
					// Check if network type doesn't exist or isn't valid
					if(networkType === Common.INVALID_LOCAL_STORAGE_ITEM || Number.isNaN(parseInt(networkType, Common.DECIMAL_NUMBER_BASE)) === true) {
					
						// Set network type to the default network type
						networkType = Consensus.DEFAULT_NETWORK_TYPE;
					}
					
					// Otherwise
					else {
					
						// Get network type in the correct format
						networkType = parseInt(networkType, Common.DECIMAL_NUMBER_BASE);
						
						// Check if the network type doesn't exist
						if(networkType < Consensus.MAINNET_NETWORK_TYPE || networkType > Consensus.TESTNET_NETWORK_TYPE) {
						
							// Set network type to the default network type
							networkType = Consensus.DEFAULT_NETWORK_TYPE;
						}
					}
				}
				
				// Otherwise
				else {
				
					// Set network type to the default network type
					var networkType = Consensus.DEFAULT_NETWORK_TYPE;
				}
				
				// Get URL parameters
				var urlParameters = Common.getUrlParameters();
			
				// Check if override network type exists
				if(Consensus.OVERRIDE_NETWORK_TYPE_URL_PARAMETER_NAME in urlParameters === true) {
				
					// Check override network type
					switch(urlParameters[Consensus.OVERRIDE_NETWORK_TYPE_URL_PARAMETER_NAME]) {
					
						// Mainnet network
						case Consensus.NETWORK_MAINNET_TEXT_VALUE:
						
							// Set network type to mainnet network type
							networkType = Consensus.MAINNET_NETWORK_TYPE;
							
							// Break
							break;
						
						// Testnet network
						case Consensus.NETWORK_TESTNET_TEXT_VALUE:
						
							// Check wallet type
							switch(Consensus.getWalletType()) {
							
								// GRIN wallet
								case Consensus.GRIN_WALLET_TYPE:
								
									// Set network type to testnet network type
									networkType = Consensus.TESTNET_NETWORK_TYPE;
									
									// Break
									break;
							}
							
							// Break
							break;
					}
				}
				
				// Check if not not a web worker and local storage is usable
				if((typeof self === "undefined" || typeof WorkerGlobalScope === "undefined" || self instanceof WorkerGlobalScope === false) && typeof localStorage !== "undefined") {
				
					// Check if saved network type needs to be updated
					if(networkType.toFixed() !== localStorage.getItem(Consensus.NETWORK_TYPE_LOCAL_STORAGE_NAME)) {
					
						// Try
						try {
					
							// Save network type in local storage
							localStorage.setItem(Consensus.NETWORK_TYPE_LOCAL_STORAGE_NAME, networkType.toFixed());
						}
						
						// Catch errors
						catch(error) {
						
						}
					}
				}
				
				// Set consensus's network type
				Consensus.networkType = networkType;
			}
			
			// Return consensus's network type
			return Consensus.networkType;
		}
		
		// Wallet type to text
		static walletTypeToText(walletType) {
		
			// Check wallet type
			switch(walletType) {
			
				// GRIN wallet type
				case Consensus.GRIN_WALLET_TYPE:
				
					// Return GRIN wallet text value
					return Consensus.WALLET_GRIN_TEXT_VALUE;
			}
		}
		
		// Network type to text
		static networkTypeToText(networkType) {
		
			// Check network type
			switch(networkType) {
			
				// Mainnet network type
				case Consensus.MAINNET_NETWORK_TYPE:
				
					// Return mainnet network text value
					return Consensus.NETWORK_MAINNET_TEXT_VALUE;
				
				// Testnet network type
				case Consensus.TESTNET_NETWORK_TYPE:
				
					// Check wallet type
					switch(Consensus.getWalletType()) {
					
						// GRIN wallet
						case Consensus.GRIN_WALLET_TYPE:
						
							// Return testnet network text value
							return Consensus.NETWORK_TESTNET_TEXT_VALUE;
					}
			}
		}
		
		// Get reward
		static getReward(isMainnet, fees, height) {
		
			// Get block reward at height
			var reward = Consensus.getBlockReward(isMainnet, height);
			
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// Default
				default:
				
					// Set dev tax to zero
					var devTax = new BigNumber(0);
			}
		
			// Subtract dev tax from reward and add fee to reward
			reward = reward.minus(devTax).plus(fees);
			
			// Return reward
			return reward;
		}
		
		// Is valid header version
		static isValidHeaderVersion(isMainnet, height, version) {
		
			// Return if version is valid at height while taking hard forks into account
			return version.isEqualTo(Consensus.getHeaderVersion(isMainnet, height)) === true;
		}
		
		// Is no recent duplicate kernel enabled
		static isNoRecentDuplicateKernelsEnabled(isMainnet) {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check if is mainnet
					if(isMainnet === true) {
					
						// Return false
						return false;
					}
					
					// Otherwise
					else {
					
						// TODO Support no recent duplicate kernels
						return false;
					}
					
					// Break
					break;
			}
		}
		
		// Block time seconds
		static get BLOCK_TIME_SECONDS() {
		
			// Return block time seconds
			return 60;
		}
		
		// Block height minute
		static get BLOCK_HEIGHT_MINUTE() {
		
			// Return block height minute
			return Math.floor(Common.SECONDS_IN_A_MINUTE / Consensus.BLOCK_TIME_SECONDS);
		}

		// Block height hour
		static get BLOCK_HEIGHT_HOUR() {
		
			// Return block height hour
			return Common.MINUTES_IN_AN_HOUR * Consensus.BLOCK_HEIGHT_MINUTE;
		}
		
		// Block height day
		static get BLOCK_HEIGHT_DAY() {
		
			// Return block height day
			return Common.HOURS_IN_A_DAY * Consensus.BLOCK_HEIGHT_HOUR;
		}

		// Block height week
		static get BLOCK_HEIGHT_WEEK() {
		
			// Return block height week
			return Common.DAYS_IN_A_WEEK * Consensus.BLOCK_HEIGHT_DAY;
		}

		// Block height year
		static get BLOCK_HEIGHT_YEAR() {
		
			// Return block height year
			return Common.WEEKS_IN_A_YEAR * Consensus.BLOCK_HEIGHT_WEEK;
		}
		
		// Coinbase maturity
		static get COINBASE_MATURITY() {
		
			// Return coinbase maturity
			return Consensus.BLOCK_HEIGHT_DAY;
		}
		
		// First block height
		static get FIRST_BLOCK_HEIGHT() {
		
			// Return first block height
			return 0;
		}
		
		// Value number base
		static get VALUE_NUMBER_BASE() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
		
					// Return value number base
					return 1E9;
			}
		}
		
		// Currency name
		static get CURRENCY_NAME() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Return currency name
					return "GRIN";
			}
		}
		
		// Slatepack address human-readable part
		static get SLATEPACK_ADDRESS_HUMAN_READABLE_PART() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
		
					// Check network type
					switch(Consensus.getNetworkType()) {
					
						// Mainnet network type
						case Consensus.MAINNET_NETWORK_TYPE:
						
							// Return Slatepack address human-readable part
							return "grin";
						
						// Testnet network type
						case Consensus.TESTNET_NETWORK_TYPE:
						
							// Return Slatepack address human-readable part
							return "tgrin";
					}
			}
		}
		
		// GRIN wallet type
		static get GRIN_WALLET_TYPE() {
		
			// Return GRIN wallet type, the value every stored wallet and transaction record carries
			return 1;
		}
		
		// Mainnet network type
		static get MAINNET_NETWORK_TYPE() {
		
			// Return mainnet network type
			return 0;
		}
		
		// Testnet type
		static get TESTNET_NETWORK_TYPE() {
		
			// Return testnet network type
			return Consensus.MAINNET_NETWORK_TYPE + 1;
		}
		
		// Legacy header version
		static get LEGACY_HEADER_VERSION() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
		
					// Return legacy header version
					return new BigNumber(1);
			}
		}
		
		// Block input weight
		static get BLOCK_INPUT_WEIGHT() {
		
			// Return block input weight
			return 1;
		}
		
		// Block output weight
		static get BLOCK_OUTPUT_WEIGHT() {
		
			// Return block output weight
			return 21;
		}
		
		// Block kernel weight
		static get BLOCK_KERNEL_WEIGHT() {
		
			// Return block kernel weight
			return 3;
		}
		
		// Maximum block weight
		static get MAXIMUM_BLOCK_WEIGHT() {
		
			// Return maximum block weight
			return 40000;
		}
		
		// BIP44 coin type
		static get BIP44_COIN_TYPE() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check network type
					switch(Consensus.getNetworkType()) {
					
						// Mainnet network
						case Consensus.MAINNET_NETWORK_TYPE:
						
							// Return BIP44 coin type
							return 592;
						
						// Testnet network
						case Consensus.TESTNET_NETWORK_TYPE:
						
							// Return BIP44 coin type
							return 1;
					}
					
					// Break
					break;
			}
		}
		
		// Explorer kernel excess URL
		static get EXPLORER_KERNEL_EXCESS_URL() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check network type
					switch(Consensus.getNetworkType()) {
					
						// Mainnet network
						case Consensus.MAINNET_NETWORK_TYPE:
						
							// Return no explorer URL
							return Consensus.NO_EXPLORER_URL;
						
						// Testnet network
						case Consensus.TESTNET_NETWORK_TYPE:
						
							// Return no explorer URL
							return Consensus.NO_EXPLORER_URL;
					}
					
					// Break
					break;
			}
		}
		
		// Explorer output commitment URL
		static get EXPLORER_OUTPUT_COMMITMENT_URL() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check network type
					switch(Consensus.getNetworkType()) {
					
						// Mainnet network
						case Consensus.MAINNET_NETWORK_TYPE:
						
							// Return no explorer URL
							return Consensus.NO_EXPLORER_URL;
						
						// Testnet network
						case Consensus.TESTNET_NETWORK_TYPE:
						
							// Return no explorer URL
							return Consensus.NO_EXPLORER_URL;
					}
					
					// Break
					break;
			}
		}
		
		// No explorer URL
		static get NO_EXPLORER_URL() {
		
			// Return no explorer URL
			return null;
		}
		
		// BIP39 wallet starting height: where a rescan of a wallet that uses BIP39 starts
		static get BIP39_WALLET_STARTING_HEIGHT() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check network type
					switch(Consensus.getNetworkType()) {
					
						// Mainnet network
						case Consensus.MAINNET_NETWORK_TYPE:
						
							// Return BIP39 wallet starting height
							return 1687446;
						
						// Testnet network
						case Consensus.TESTNET_NETWORK_TYPE:
						
							// Return BIP39 wallet starting height
							return 1195819;
					}
					
					// Break
					break;
			}
		}
	
	// Private
	
		// Get block reward
		static getBlockReward(isMainnet, height) {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Return block reward
					return new BigNumber("60000000000");
			}
		}
		
		// Get header version
		static getHeaderVersion(isMainnet, height) {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
				
					// Check if mainnet
					if(isMainnet === true) {
					
						// Get header version based on number of hard forks
						var headerVersion = height.dividedToIntegerBy(Consensus.HARD_FORK_INTERVAL).plus(1);
						
						// Check if header version is greater than the maximum header version
						if(headerVersion.isGreaterThan(Consensus.MAXIMUM_HEADER_VERSION) === true)
						
							// Set header version to the maximum header version
							headerVersion = new BigNumber(Consensus.MAXIMUM_HEADER_VERSION);
						
						// Return header version
						return headerVersion;
					}
					
					// Otherwise
					else {
					
						// Check is height is less than first hard fork height
						if(height.isLessThan(Consensus.FIRST_HARD_FORK_HEIGHT) === true)
						
							// Return legacy header version
							return Consensus.LEGACY_HEADER_VERSION;
						
						// Otherwise check if height is less than second hard fork height
						else if(height.isLessThan(Consensus.SECOND_HARD_FORK_HEIGHT) === true)
						
							// Return second header version
							return Consensus.LEGACY_HEADER_VERSION.plus(1);
						
						// Otherwise check if height is less than third hard fork height
						else if(height.isLessThan(Consensus.THIRD_HARD_FORK_HEIGHT) === true)
						
							// Return third header version
							return Consensus.LEGACY_HEADER_VERSION.plus(2);
						
						// Otherwise check if height is less than fourth hard forks height
						else if(height.isLessThan(Consensus.FOURTH_HARD_FORK_HEIGHT) === true)
						
							// Return fourth header version
							return Consensus.LEGACY_HEADER_VERSION.plus(3);
						
						// Otherwise
						else
						
							// Return fifth header version
							return Consensus.LEGACY_HEADER_VERSION.plus(4);
					}
					
					// Break
					break;
			}
		}
		
		// Hard fork interval
		static get HARD_FORK_INTERVAL() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
		
					// Return hard fork interval
					return Math.floor(Consensus.BLOCK_HEIGHT_YEAR / 2);
			}
		}
		
		// First hard fork height
		static get FIRST_HARD_FORK_HEIGHT() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
			
					// Return first hard fork height
					return 185040;
			}
		}
		
		// Second hard fork height
		static get SECOND_HARD_FORK_HEIGHT() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
			
					// Return second hard fork height
					return 298080;
			}
		}
		
		// Third hard fork height
		static get THIRD_HARD_FORK_HEIGHT() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
			
					// Return third hard fork height
					return 552960;
			}
		}
		
		// Fourth hard fork height
		static get FOURTH_HARD_FORK_HEIGHT() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
			
					// Return fourth hard fork height
					return 642240;
			}
		}
		
		// Maximum header version
		static get MAXIMUM_HEADER_VERSION() {
		
			// Check wallet type
			switch(Consensus.getWalletType()) {
			
				// GRIN wallet
				case Consensus.GRIN_WALLET_TYPE:
			
					// Return maximum header version
					return 5;
			}
		}
		
		// Default network type
		static get DEFAULT_NETWORK_TYPE() {
		
			// Return default network type
			return Consensus.MAINNET_NETWORK_TYPE;
		}
		
		// Wallet GRIN value
		static get WALLET_GRIN_TEXT_VALUE() {
		
			// Return wallet GRIN text value
			return (typeof Language !== "undefined") ? Language.getDefaultTranslation('Grin') : "Grin";
		}
		
		// Network mainnet value
		static get NETWORK_MAINNET_TEXT_VALUE() {
		
			// Return network mainnet text value
			return (typeof Language !== "undefined") ? Language.getDefaultTranslation('Mainnet') : "Mainnet";
		}
		
		// Network testnet value
		static get NETWORK_TESTNET_TEXT_VALUE() {
		
			// Return network testnet text value
			return (typeof Language !== "undefined") ? Language.getDefaultTranslation('Testnet') : "Testnet";
		}
		
		// Override wallet type URL parameter name
		static get OVERRIDE_WALLET_TYPE_URL_PARAMETER_NAME() {
		
			// Return override wallet type URL parameter name
			return "Override Wallet Type";
		}
		
		// Override network type URL parameter name
		static get OVERRIDE_NETWORK_TYPE_URL_PARAMETER_NAME() {
		
			// Return override network type URL parameter name
			return "Override Network Type";
		}
		
		// Network type local storage name
		static get NETWORK_TYPE_LOCAL_STORAGE_NAME() {
		
			// Return network type local storage name
			return "Network Type";
		}
}


// Main function

// Set global object's consensus
globalThis["Consensus"] = Consensus;

// Check if not not a web worker
if(typeof self === "undefined" || typeof WorkerGlobalScope === "undefined" || self instanceof WorkerGlobalScope === false) {

	// Initialize consensus
	Consensus.initialize();
}
