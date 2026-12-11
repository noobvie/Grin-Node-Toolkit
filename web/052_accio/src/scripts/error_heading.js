// Use strict
"use strict";


// Main function

// Get message display header
var messageDisplayHeader = getElement(getElement(document, "aside", "message"), "h2", "translatable");

// Check if language is saved in local storage
var savedLanguage = (typeof localStorage !== "undefined") ? localStorage.getItem(LANGUAGE_LOCAL_STORAGE_NAME) : INVALID_LOCAL_STORAGE_ITEM;

if(savedLanguage !== INVALID_LOCAL_STORAGE_ITEM) {

	// Check if the page has a heading in the saved language
	if(Object.prototype.hasOwnProperty.call(PAGE_TEXT["error"], savedLanguage) === true)
		
		// Set message display header to the saved language's heading
		messageDisplayHeader["innerHTML"] = escapeHtml(PAGE_TEXT["error"][savedLanguage]);
}
