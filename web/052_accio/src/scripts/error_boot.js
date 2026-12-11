// Use strict
"use strict";


// Constants

// Index not found
var INDEX_NOT_FOUND = -1;

// Language local storage name
var LANGUAGE_LOCAL_STORAGE_NAME = "Language";

// Invalid local storage item
var INVALID_LOCAL_STORAGE_ITEM = null;

// Page text: this error page's title, heading and message in every language,
// keyed by language identifier (the page's <script type="application/json"
// class="pageText"> block, written by the build). An app and a site word the
// maintenance message differently: there "app_message" holds the app's wording.
var PAGE_TEXT = JSON.parse(getElement(document, "script", "pageText")["text"]);


// Supporting function implementation

// Array index
function arrayIndex(array, value) {

	// Go through all values in the array
	for(var i = 0; i < array["length"]; ++i)
	
		// Check if array value matches the value
		if(array[i] === value)
		
			// Return index
			return i;
	
	// Return index not found
	return INDEX_NOT_FOUND;
}

// Has class
function hasClass(element, className) {

	// Check if element has classes
	if(typeof element["className"] !== "undefined" && element["className"] !== null && element["className"]["length"] !== 0) {
	
		// Get all of the element's classes
		var classes = element["className"].split(" ");
		
		// Check if element has the class
		var classIndex = arrayIndex(classes, className);
		if(classIndex !== INDEX_NOT_FOUND)
		
			// Return true
			return true;
	}
	
	// Return false
	return false;
}

// Get element
function getElement(parent, tagName, className) {

	// Get all elements with the tag name
	var elements = parent.getElementsByTagName(tagName);
	
	// Go through all elements with the tag name
	for(var i = 0; i < elements["length"]; ++i)
	
		// Check if element has the class
		if(hasClass(elements[i], className) === true)
		
			// Return element
			return elements[i];
}

// Escape HTML
function escapeHtml(string) {

	// Initialize result
	var result = "";
	
	// Go through all characters in the string
	for(var i = 0; i < string["length"]; ++i) {
	
		// Check if character is a less than
		if(string.charAt(i) === "<")
		
			// Append less than HTML entity to result
			result += "&lt;";
		
		// Otherwise check if character is a greater than
		else if(string.charAt(i) === ">")
		
			// Append greater than HTML entity to result
			result += "&gt;";
		
		// Otherwise check if character is an ampersand
		else if(string.charAt(i) === "&")
		
			// Append ampersand HTML entity to result
			result += "&amp;";
		
		// Otherwise
		else
		
			// Append character to result
			result += string.charAt(i);
	}
	
	// Return result
	return result;
}

// Is extension
function isExtension() {

	// Return if extension
	return typeof location !== "undefined" && location["protocol"]["length"] > "-extension:"["length"] && location["protocol"].substring(location["protocol"]["length"] - "-extension:"["length"]) === "-extension:";
}

// Is mobile app
function isMobileApp() {

	// Return if mobile app
	return typeof MobileApp !== "undefined";
}

// Is app
function isApp() {

	// Return if app
	return isMobileApp() === true || (isExtension() === false && ((typeof navigator === "object" && navigator !== null && "standalone" in navigator === true && navigator["standalone"] === true) || (typeof matchMedia === "function" && (matchMedia("(display-mode: standalone)")["matches"] === true || matchMedia("(display-mode: window-controls-overlay)")["matches"] === true))));
}


// Main function

// Log message
console.log("%c%s", "color: red; font-size: 30px; text-transform: uppercase;", "{{t.js "If someone asked you to copy/paste something here you are being scammed!!!"}}");

// Make older browsers aware of newer tags
document.createElement("aside");
document.createElement("section");

// Check if language is saved in local storage
var savedLanguage = (typeof localStorage !== "undefined") ? localStorage.getItem(LANGUAGE_LOCAL_STORAGE_NAME) : INVALID_LOCAL_STORAGE_ITEM;

if(savedLanguage !== INVALID_LOCAL_STORAGE_ITEM) {

	// Check if the page has a title in the saved language
	if(Object.prototype.hasOwnProperty.call(PAGE_TEXT["title"], savedLanguage) === true)
		
		// Set title to the saved language's title
		document["title"] = PAGE_TEXT["title"][savedLanguage];
}
