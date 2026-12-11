// Use strict
"use strict";


// Constants

// Files
var FILES = {{json.raw "files"}};

// Copyright year
var COPYRIGHT_YEAR = {{const.js "COPYRIGHT_YEAR"}};

// Default language
var DEFAULT_LANGUAGE = "{{const.js "DEFAULT_LANGUAGE"}}";

// Background color
var BACKGROUND_COLOR = "{{const.js "BACKGROUND_COLOR"}}";

// Scroll tolerance
var SCROLL_TOLERANCE = 2;


// Global variables

// DOM content loaded
var domContentLoaded = false;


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

// Add event
function addEvent(element, event, callback) {

	// Check if element add event listener is supported
	if(typeof element.addEventListener !== "undefined")
	
		// Add event listener to the element
		element.addEventListener(event, callback);
	
	// Otherwise check if element attach event is supported
	else if(typeof element.attachEvent !== "undefined")
	
		// Attach event to the element
		element.attachEvent("on" + event, callback);
}

// Add class
function addClass(element, className) {

	// Check if element has no classes
	if(typeof element["className"] === "undefined" || element["className"] === null || element["className"]["length"] === 0)
	
		// Set element's classes to class
		element["className"] = className;
	
	// Otherwise
	else {
	
		// Get all of the element's classes
		var classes = element["className"].split(" ");
		
		// Check if element doesn't already have the class
		if(arrayIndex(classes, className) === INDEX_NOT_FOUND)
		
			// Append class to element's classes
			element["className"] += " " + className;
	}
}

// Remove class
function removeClass(element, className) {

	// Check if element has classes
	if(typeof element["className"] !== "undefined" && element["className"] !== null && element["className"]["length"] !== 0) {
	
		// Get all of the element's classes
		var classes = element["className"].split(" ");
		
		// Check if element has the class
		var classIndex = arrayIndex(classes, className);
		if(classIndex !== INDEX_NOT_FOUND) {
		
			// Remove class from classes
			classes.splice(classIndex, 1);
			
			// Set element's classes to changed classes
			element["className"] = classes.join(" ");
		}
	}
}

// On resize
function onResize() {

	// Get message display
	var messageDisplay = getElement(document, "aside", "message");
	
	// Get message display text
	var messageDisplayText = messageDisplay.getElementsByTagName("p")[0];
	
	// Check if message display is shown
	if(hasClass(messageDisplay, "hide") === false || hasClass(messageDisplay, "errorShow") === true) {
		
		// Check if message display text has scroll bars
		if(messageDisplayText["scrollHeight"] > messageDisplayText["clientHeight"]) {
		
			// Add message display text separator
			addClass(messageDisplayText["parentNode"], "separate");
			
			// Check if message display text's offset width is supported
			if(typeof messageDisplayText["offsetWidth"] !== "undefined" && messageDisplayText["offsetWidth"] !== null) {
			
				// Get scrollbar width
				var scrollbarWidth = messageDisplayText["offsetWidth"] - messageDisplayText["clientWidth"] + "px";
			
				// Set message display arrows margin to scrollbar width
				getElement(messageDisplay, "span", "upArrow")["style"]["marginRight"] = scrollbarWidth;
				getElement(messageDisplay, "span", "downArrow")["style"]["marginRight"] = scrollbarWidth;
			}
			
			// Otherwise
			else {
			
				// Set message display arrows margin to a safe value
				addClass(getElement(messageDisplay, "span", "upArrow"), "safeMargin");
				addClass(getElement(messageDisplay, "span", "downArrow"), "safeMargin");
			}
				
		}
		
		// Otherwise
		else
		
			// Remove message display text separator
			removeClass(messageDisplayText["parentNode"], "separate");
	}
	
	// Otherwise
	else
	
		// Remove message display text separator
		removeClass(messageDisplayText["parentNode"], "separate");
	
	// Scroll message display text to add or remove arrows
	onScroll();
}

// On scroll
function onScroll() {

	// Get message display text
	var messageDisplayText = getElement(document, "aside", "message").getElementsByTagName("p")[0];
	
	// Check if message display text's scroll top is supported
	if(typeof messageDisplayText["scrollTop"] !== "undefined" && messageDisplayText["scrollTop"] !== null) {
	
		// Check if scrolled to the top
		if(messageDisplayText["scrollTop"] <= 0)
		
			// Hide scroll up arrow
			removeClass(messageDisplayText["parentNode"], "scrollUp");
		
		// Otherwise
		else
		
			// Show scroll up arrow
			addClass(messageDisplayText["parentNode"], "scrollUp");
		
		// Check if scrolled to the bottom
		if(Math.abs(messageDisplayText["scrollHeight"] - messageDisplayText["clientHeight"] - messageDisplayText["scrollTop"]) <= SCROLL_TOLERANCE || messageDisplayText["scrollHeight"] - messageDisplayText["scrollTop"] <= messageDisplayText["clientHeight"]) {
		
			// Hide scroll down arrow
			removeClass(messageDisplayText["parentNode"], "scrollDown");
		}
		
		// Otherwise
		else {
		
			// Show scroll down arrow
			addClass(messageDisplayText["parentNode"], "scrollDown");
		}
	}
	
	// Otherwise
	else {
	
		// Hide scroll up arrow
		removeClass(messageDisplayText["parentNode"], "scrollUp");
	
		// Hide scroll down arrow
		removeClass(messageDisplayText["parentNode"], "scrollDown");
	}
}


// Main function

// Document ready state change event
addEvent(document, "readystatechange", function(event) {

	// Check if document is complete
	if(document["readyState"] === "complete") {

		// Check if DOM content hasn't already loaded
		if(domContentLoaded === false) {
	
			// Set DOM content loaded
			domContentLoaded = true;
			
			// Get body
			var body = getElement(document, "body", "loading");
			
			// Hide loading
			removeClass(body, "loading");
		
			// Get message display
			var messageDisplay = getElement(document, "aside", "message");
			
			// Get message display text
			var messageDisplayText = messageDisplay.getElementsByTagName("p")[0];
	
			// Window resize event
			addEvent(window, "resize", onResize);
			
			// Message display text scroll event
			addEvent(messageDisplayText, "scroll", onScroll);
			
			// Resize window
			onResize();
			
			// Check if message display text's scroll top is supported
			if(typeof messageDisplayText["scrollTop"] !== "undefined" && messageDisplayText["scrollTop"] !== null)
		
				// Scroll to the top of message display text
				messageDisplayText["scrollTop"] = 0;
			
			// Check if language exists
			if(typeof Language !== "undefined") {
			
				// Show language display
				Language.showDisplay();
			}
		}
	}
});
