// Helpers for tests that answer approval links like a person in a browser.

/** The approval link in the text of a tool result, or an empty string when there is none. */
export const approvalLinkIn = (text: string): string => /https?:\/\/\S+\/approve\?\S+/.exec(text)?.[0] ?? "";

/** The value of a hidden form field on a page, or an empty string when there is none. */
export function formField(html: string, name: string): string {
	const marker = `name="${name}" value="`;
	const start = html.indexOf(marker);
	return start === -1 ? "" : html.slice(start + marker.length, html.indexOf('"', start + marker.length));
}

/** The `name=value` part of the first cookie a response sets. */
export const firstCookie = (response: Response): string => response.headers.getSetCookie().at(0)?.split(";", 1).at(0) ?? "";
