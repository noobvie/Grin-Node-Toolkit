// Use strict
"use strict";


// Constants

// Index not found
var INDEX_NOT_FOUND = -1;

// Scroll tolerance
var SCROLL_TOLERANCE = 2;

// Show loading delay milliseconds
var SHOW_LOADING_DELAY_MILLISECONDS = 100;

// Language local storage name
var LANGUAGE_LOCAL_STORAGE_NAME = "Language";

// Invalid local storage item
var INVALID_LOCAL_STORAGE_ITEM = null;


// Global variables

// Loading error occurred
var loadingErrorOccurred = false;

// Script error occurred
var scriptErrorOccurred = false;

// DOM content loaded
var domContentLoaded = false;

// Error shown
var errorShown = false;

// Use application error handler
var useApplicationErrorHandler = false;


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

// On resize
function onResize() {

	// Get message display
	var messageDisplay = getElement(document, "aside", "message");
	
	// Get message display text
	var messageDisplayText = messageDisplay.getElementsByTagName("p")[0];
	
	// Check if message display is shown
	if(hasClass(messageDisplay, "hide") === false || hasClass(messageDisplay, "noScriptShow") === true) {
		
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

// Show error
function showError() {

	// Check if error hasn't been shown and not using the application error handler
	if(errorShown === false && useApplicationErrorHandler === false) {
	
		// Set error shown
		errorShown = true;
		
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
		
		// Check if a loading error occurred
		if(loadingErrorOccurred === true) {
		
								
				// Set header message
				var headerMessage = "{{t.js "Loading Error"}}";
				
				// Set header text
				var headerText = "{{dt.js "Loading Error"}}";
				
				// Check if is an app
				if(isApp() === true) {
				
					// Set text message
					var textMessage = "{{t.js "Failed to load resources. Restart this app to try again."}}";
					
					// Set text text
					var textText = "{{dt.js "Failed to load resources. Restart this app to try again."}}";
				}
				
				// Otherwise
				else {
				
					// Set text message
					var textMessage = "{{t.js "Failed to load resources. Refresh this site to try again."}}";
					
					// Set text text
					var textText = "{{dt.js "Failed to load resources. Refresh this site to try again."}}";
				}
				
							}
	
		// Otherwise check if a script error occurred
		else if(scriptErrorOccurred === true) {
		
			// Set header message
			var headerMessage = "{{t.js "Compatibility Error"}}";
			
			// Set header text
			var headerText = "{{dt.js "Compatibility Error"}}";
			
			// Check if is a mobile app
			if(isMobileApp() === true) {
			
				// Set text message
				var textMessage = "{{t.js "Your device isn't compatible."}}";
				
				// Set text text
				var textText = "{{dt.js "Your device isn't compatible."}}";
			}
			
			// Otherwise
			else {
		
				// Set text message
				var textMessage = "{{t.js "Your browser isn't compatible. Update your browser to continue."}}";
				
				// Set text text
				var textText = "{{dt.js "Your browser isn't compatible. Update your browser to continue."}}";
			}
		}
		
		// Get loading display
		var loadingDisplay = getElement(document, "div", "loading");
		
		// Get message display header
		var messageDisplayHeader = messageDisplay.getElementsByTagName("h2")[0];
		
		// Set message display header message
		messageDisplayHeader["innerHTML"] = escapeHtml(headerMessage);
		
		// Check if message display header dataset is supported
		if(typeof messageDisplayHeader["dataset"] !== "undefined")
		
			// Set message display header dataset text
			messageDisplayHeader["dataset"]["text"] = headerText;
		
		// Get message display text content
		var messageDisplayTextContent = getElement(messageDisplayText, "span", "text").getElementsByTagName("span")[0];
		
		// Set message display text content message
		messageDisplayTextContent["innerHTML"] = escapeHtml(textMessage);
		
		// Check if message display text content dataset is supported
		if(typeof messageDisplayTextContent["dataset"] !== "undefined")
		
			// Set message display text content dataset text
			messageDisplayTextContent["dataset"]["text"] = textText;
		
		// Set timeout
		setTimeout(function() {
		
			// Check if message display text's scroll top is supported
			if(typeof messageDisplayText["scrollTop"] !== "undefined" && messageDisplayText["scrollTop"] !== null)
		
				// Scroll to the top of message display text
				messageDisplayText["scrollTop"] = 0;
			
			// Show message display
			removeClass(messageDisplay, "hide");
			
			// Prevent message display arrows from fading
			addClass(messageDisplay, "noArrowTransition");
			
			// Resize window to add or remove text separator
			onResize();
			
			// Allow message display arrows to fade
			removeClass(messageDisplay, "noArrowTransition");
			
			// Hide loading display spinner
			addClass(getElement(loadingDisplay, "div", "spinner"), "hide");
		
			// Check if splash screen is showing
			if(hasClass(body, "splashScreen") === true) {
			
				// Set timeout
				setTimeout(function() {
				
					// Check if is a mobile app
					if(isMobileApp() === true) {
					
						// Hide mobile app's splash screen
						MobileApp.hideSplashScreen();
					}
					
					// Allow transitions
					removeClass(body, "splashScreen")
				}, 0);
			}
		
		}, (hasClass(body, "splashScreen") === true) ? 0 : SHOW_LOADING_DELAY_MILLISECONDS);
		
		// Check if history is supported and URL query string exists
		if(typeof history === "object" && history !== null && typeof URL_QUERY_STRING !== "undefined") {
		
			// Try
			try {
			
				// Change displayed URL to include the query string
				history.replaceState(NO_STATE, document["title"], ((location["protocol"] === "file:" || location["protocol"] === "content:") ? location["protocol"] + "//" : "") + location["pathname"] + URL_QUERY_STRING);
			}
			
			// Catch errors
			catch(error) {
			
			}
		}
	}
}

// Startup error occurred
function startupErrorOccurred() {

	// Return if a loading or script error occurred
	return loadingErrorOccurred === true || scriptErrorOccurred === true;
}

// Process loading error
function processLoadingError(element, failed) {

	// Check if resource failed to load
	if(failed === true || (typeof element["sheet"] !== "undefined" && element["sheet"] !== null && typeof element["sheet"]["cssRules"] !== "undefined" && element["sheet"]["cssRules"] !== null && element["sheet"]["cssRules"]["length"] === 0)) {
	
		// Check if not using the application error handler
		if(useApplicationErrorHandler === false) {
		
			// Set loading error occurred
			loadingErrorOccurred = true;
		}
		
		// Check if DOM content was already loaded
		if(domContentLoaded === true)
		
			// Show error
			showError();
	}
}

// Enable application error handler
function enableApplicationErrorHandler() {

	// Set use application error handler
	useApplicationErrorHandler = true;
}

// Using application error handler
function usingApplicationErrorHandler() {

	// Return if using application error handler
	return useApplicationErrorHandler === true;
}


// Main function

// Log message
console.log("%c%s", "color: red; font-size: 30px; text-transform: uppercase;", "{{t.js "If someone asked you to copy/paste something here you are being scammed!!!"}}");

// Make older browsers aware of newer tags
document.createElement("aside");
document.createElement("section");

// Window error event
addEvent(window, "error", function() {

	// Check if not using the application error handler
	if(useApplicationErrorHandler === false) {

		// Set script error occurred
		scriptErrorOccurred = true;
	}
	
	// Check if DOM content was already loaded
	if(domContentLoaded === true)
	
		// Show error
		showError();
});

// Document ready state change event
addEvent(document, "readystatechange", function(event) {

	// Check if document is complete
	if(document["readyState"] === "complete") {
	
		// Check if DOM content hasn't already loaded
		if(domContentLoaded === false) {
	
			// Set DOM content loaded
			domContentLoaded = true;
			
			// Check if a startup error occurred
			if(startupErrorOccurred() === true)
			
				// Show error
				showError();
		}
	}
});

// Check if language is saved in local storage
var savedLanguage = (typeof localStorage !== "undefined") ? localStorage.getItem(LANGUAGE_LOCAL_STORAGE_NAME) : INVALID_LOCAL_STORAGE_ITEM;

if(savedLanguage !== INVALID_LOCAL_STORAGE_ITEM) {

	// Check saved language
	switch(savedLanguage) {
	
		{{frag.raw "title_cases"}}				
	}
}
