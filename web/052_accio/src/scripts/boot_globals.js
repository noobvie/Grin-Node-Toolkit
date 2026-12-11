// Use strict
"use strict";


// Constants

// HTTPS server address
var HTTPS_SERVER_ADDRESS = {{frag.raw "https_server_address"}};

// Tor server address
var TOR_SERVER_ADDRESS = {{frag.raw "tor_server_address"}};

// Files
var FILES = {{json.raw "files"}};

// Copyright year
var COPYRIGHT_YEAR = {{const.js "COPYRIGHT_YEAR"}};

// Default language
var DEFAULT_LANGUAGE = "{{const.js "DEFAULT_LANGUAGE"}}";

// Background color
var BACKGROUND_COLOR = "{{const.js "BACKGROUND_COLOR"}}";

// Version number
var VERSION_NUMBER = "{{const.js "VERSION_NUMBER"}}";

// Version release date
var VERSION_RELEASE_DATE = "{{const.js "VERSION_RELEASE_DATE"}}";

// Version changes
var VERSION_CHANGES = [

	{{frag.raw "version_changes_js"}}			
];

// Attributions
var ATTRIBUTIONS = {{json.raw "attributions"}};

// Access timestamp
var ACCESS_TIMESTAMP = Date.now();

// URL query string
var URL_QUERY_STRING = location["search"];

// No state
var NO_STATE = null;

// Language change event
var LANGUAGE_CHANGE_EVENT = "LanguageChangeEvent";


// Main function

// Check if history is supported
if(typeof history === "object" && history !== null) {

	// Check if a startup error didn't occur
	if(startupErrorOccurred() === false) {
	
		// Try
		try {
		
			// Change displayed URL to remove query string
			history.replaceState(NO_STATE, document["title"], ((location["protocol"] === "file:" || location["protocol"] === "content:") ? location["protocol"] + "//" : "") + location["pathname"]);
		}
		
		// Catch errors
		catch(error) {
		
		}
	}
	
	// Title language change event
	addEvent(getElement(document, "title", "translatable"), LANGUAGE_CHANGE_EVENT, function() {
	
		// Set timeout
		setTimeout(function() {
		
			// Check if a startup error didn't occur
			if(startupErrorOccurred() === false) {
		
				// Try
				try {
				
					// Change displayed URL to remove query string
					history.replaceState(NO_STATE, document["title"], ((location["protocol"] === "file:" || location["protocol"] === "content:") ? location["protocol"] + "//" : "") + location["pathname"]);
				}
				
				// Catch errors
				catch(error) {
				
				}
			}
		}, 0);
	});
}


// Supporting function implementation

// Add minified suffix
function addMinifiedSuffix(file) {

	// Get file's suffix offset
	var suffixOffset = file.lastIndexOf(".");
	
	// Check if file contains no suffix
	if(suffixOffset === INDEX_NOT_FOUND || suffixOffset < "./"["length"])
	
		// Return file with minified suffix at the end
		return file + ".min";
	
	// Otherwise
	else
	
		// Return file with minified suffix insert before its suffix
		return file.substring(0, suffixOffset) + ".min" + file.substring(suffixOffset);
}

// Get resource
function getResource(file) {

	// Return resource with version
	return ((file in FILES === true && FILES[file]["Minified"] === true) ? addMinifiedSuffix(file) : file) + ((file in FILES === true && FILES[file]["Version"] !== 0) ? "?" + FILES[file]["Version"] : "");
}
