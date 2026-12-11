// Use strict
"use strict";


// Main function

// Check if jQuery, common, and language exists
if(typeof jQuery === "function" && typeof Common !== "undefined" && typeof Language !== "undefined") {

	// Get message text display
	var messageTextDisplay = $("aside.message").find("p").children("span.text").children("span");

	// Check if is an app
	if(Common.isApp() === true) {
	
		// Set message
		var message = Language.getDefaultTranslation('This app is currently down for maintenance.');
	}
	
	// Otherwise
	else {
	
		// Set message
		var message = Language.getDefaultTranslation('This site is currently down for maintenance.');
	}
	
	// Replace message text display
	messageTextDisplay.replaceWith(Language.createTranslatableContainer("<span>", message));
}
