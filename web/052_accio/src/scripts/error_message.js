// Use strict
"use strict";


// Main function

// Get message display text
var messageDisplayText = getElement(getElement(getElement(document, "aside", "message"), "span", "text"), "span", "translatable");

// Check if language is saved in local storage
var savedLanguage = (typeof localStorage !== "undefined") ? localStorage.getItem(LANGUAGE_LOCAL_STORAGE_NAME) : INVALID_LOCAL_STORAGE_ITEM;

if(savedLanguage !== INVALID_LOCAL_STORAGE_ITEM) {

	// Check if the page has a message in the saved language
	if(Object.prototype.hasOwnProperty.call(PAGE_TEXT["message"], savedLanguage) === true) {
		
		// Check if the page words its message differently for an app and is an app
		if("app_message" in PAGE_TEXT === true && isApp() === true)
			
			// Set message display text to the saved language's app message
			messageDisplayText["innerHTML"] = escapeHtml(PAGE_TEXT["app_message"][savedLanguage]);
		
		// Otherwise
		else
			
			// Set message display text to the saved language's message
			messageDisplayText["innerHTML"] = escapeHtml(PAGE_TEXT["message"][savedLanguage]);
	}
}
