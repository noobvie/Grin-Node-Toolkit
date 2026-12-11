// Use strict
"use strict";


// Index.html loads its assets without inline event handlers (the Content
// Security Policy refuses them). An element whose loading must be checked
// says so with data-loading-check, listing the events that check it: "error"
// (failed to load) and, on a stylesheet, "load" (loaded, but maybe empty).
// One listener on the document serves them all. Load and error events do not
// bubble, but they do pass through the document in the capture phase on their
// way to the element, and this runs before the first such element is parsed.
// It needs scripts/boot.js (processLoadingError and its helpers) loaded first.


// Constants

// Loading check attribute
var LOADING_CHECK_ATTRIBUTE = "data-loading-check";


// Supporting function implementation

// Is loading checked
function isLoadingChecked(element, event) {
	
	// Check if element can have attributes
	if(typeof element === "object" && element !== null && typeof element.getAttribute === "function") {
		
		// Get element's loading check
		var loadingCheck = element.getAttribute(LOADING_CHECK_ATTRIBUTE);
		
		// Return if the loading check lists the event
		return loadingCheck !== null && arrayIndex(loadingCheck.split(" "), event) !== INDEX_NOT_FOUND;
	}
	
	// Return false
	return false;
}


// Main function

// Check if document add event listener is supported
if(typeof document.addEventListener !== "undefined") {
	
	// Document error event in the capture phase
	document.addEventListener("error", function(event) {
		
		// Check if the element's loading is checked for errors
		if(isLoadingChecked(event["target"], "error") === true)
			
			// Process loading error for the element that failed to load
			processLoadingError(event["target"], true);
	}, true);
	
	// Document load event in the capture phase
	document.addEventListener("load", function(event) {
		
		// Check if the element's loading is checked on load
		if(isLoadingChecked(event["target"], "load") === true)
			
			// Process loading error for the element that loaded
			processLoadingError(event["target"]);
	}, true);
}
