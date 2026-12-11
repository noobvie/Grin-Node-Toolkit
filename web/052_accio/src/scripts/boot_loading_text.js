// Use strict
"use strict";


// Main function

// Get loading display text
var loadingDisplayText = getElement(getElement(document, "div", "loading"), "p", "translatable");

// Check if loading display text isn't empty
if(loadingDisplayText["innerHTML"]["length"] !== 0) {

	// Check if language is saved in local storage
	var savedLanguage = (typeof localStorage !== "undefined") ? localStorage.getItem(LANGUAGE_LOCAL_STORAGE_NAME) : INVALID_LOCAL_STORAGE_ITEM;
	
	if(savedLanguage !== INVALID_LOCAL_STORAGE_ITEM) {
	
		// Check saved language
		switch(savedLanguage) {
		
			{{frag.raw "loading_cases"}}											
		}
	}
}
