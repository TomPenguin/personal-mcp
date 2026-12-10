import { type Effects } from "./effects.js";
import { base64Url } from "./github.js";
import { type GitHubUser } from "./tool.js";

type Hmac = Effects["hmac"];

const encode = (text: string): string => base64Url(new TextEncoder().encode(text));

const decode = (text: string): string | undefined => {
	try {
		const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
		return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0));
	} catch {
		return undefined;
	}
};

/** Compares two texts in time that does not depend on where they differ. */
const isSameText = (a: string, b: string): boolean => {
	const left = new TextEncoder().encode(a);
	const right = new TextEncoder().encode(b);
	return left.length === right.length && left.reduce((difference, byte, index) => difference | (byte ^ (right.at(index) ?? 0)), 0) === 0;
};

/** Signs `value` with `key`. The result contains `value`, so do not sign secrets. */
export async function signValue(hmac: Hmac, key: string, value: string): Promise<string> {
	const payload = encode(value);
	return `${payload}.${base64Url(await hmac(key, payload))}`;
}

/** Returns the value `signValue` signed with `key`, or `undefined` when the signature does not match. */
export async function verifyValue(hmac: Hmac, key: string, signed: string): Promise<string | undefined> {
	const [payload, signature, ...rest] = signed.split(".");
	if (!payload || !signature || rest.length > 0) {
		return undefined;
	}
	const expected = base64Url(await hmac(key, payload));
	return isSameText(expected, signature) ? decode(payload) : undefined;
}

/** How long a link from `ToolContext.link` stays valid. */
export const LINK_LIFETIME_MS = 10 * 60 * 1000;

interface LinkClaims {
	readonly login: string;
	readonly name: string;
	readonly path: string;
	readonly expires: number;
}

/** Creates the `link` query value that ties a request to `path` to the signed-in `user`. */
export function createLinkToken(
	effects: Pick<Effects, "hmac" | "now">,
	key: string,
	user: GitHubUser,
	path: string,
): Promise<string> {
	const claims: LinkClaims = { login: user.login, name: user.name, path, expires: effects.now() + LINK_LIFETIME_MS };
	return signValue(effects.hmac, key, JSON.stringify(claims));
}

const parseClaims = (value: string): Partial<LinkClaims> | undefined => {
	try {
		return JSON.parse(value) as Partial<LinkClaims> | undefined;
	} catch {
		return undefined;
	}
};

const isValidClaims = (claims: Partial<LinkClaims> | undefined, path: string, now: number): claims is LinkClaims =>
	typeof claims?.login === "string" &&
	typeof claims.name === "string" &&
	claims.path === path &&
	typeof claims.expires === "number" &&
	claims.expires > now;

/** Returns the user a `link` value was created for, or `undefined` when it is invalid, expired or for another path. */
export async function readLinkToken(
	effects: Pick<Effects, "hmac" | "now">,
	key: string,
	token: string,
	path: string,
): Promise<GitHubUser | undefined> {
	const value = await verifyValue(effects.hmac, key, token);
	const claims = value === undefined ? undefined : parseClaims(value);
	return isValidClaims(claims, path, effects.now()) ? { login: claims.login, name: claims.name } : undefined;
}

/** Builds a link to `path` on `origin` for `user`, with `params` and a signed `link` value. */
export async function buildLink(
	effects: Pick<Effects, "hmac" | "now">,
	options: {
		readonly key: string;
		readonly origin: string;
		readonly user: GitHubUser;
		readonly path: string;
		readonly params?: Readonly<Record<string, string>>;
	},
): Promise<string> {
	const token = await createLinkToken(effects, options.key, options.user, options.path);
	const params = Object.entries(options.params ?? {}).filter(([name]) => name !== "link");
	const query = new URLSearchParams([...params, ["link", token]]);
	return `${new URL(options.path, options.origin).href}?${query.toString()}`;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");

	const clock = (now: number) => ({ hmac: runtimeEffects.hmac, now: () => now });
	const fixedHmac = () => Promise.resolve(new Uint8Array([1]));
	const user = { login: "octocat", name: "The Octocat" };

	describe("signValue and verifyValue", () => {
		it("round-trips a value and rejects changes or another key", async () => {
			const signed = await signValue(runtimeEffects.hmac, "key", "octocat");
			expect(await verifyValue(runtimeEffects.hmac, "key", signed)).toBe("octocat");
			expect(await verifyValue(runtimeEffects.hmac, "other", signed)).toBeUndefined();
			const [payload, signature] = signed.split(".", 2);
			expect(await verifyValue(runtimeEffects.hmac, "key", `${payload}x.${signature}`)).toBeUndefined();
			await Promise.all(
				["", "a", "a.b.c", ".", `${payload}.`].map(async (bad) => {
					expect(await verifyValue(runtimeEffects.hmac, "key", bad), bad).toBeUndefined();
				}),
			);
		});

		it("returns undefined for a correctly signed payload that is not base64url", async () => {
			expect(await verifyValue(fixedHmac, "key", "%%%.AQ")).toBeUndefined();
		});
	});

	describe("link tokens", () => {
		it("identify the user for the path until they expire", async () => {
			const token = await createLinkToken(clock(1000), "key", user, "/oauth/start");
			expect(await readLinkToken(clock(1000 + LINK_LIFETIME_MS - 1), "key", token, "/oauth/start")).toEqual(user);
			expect(await readLinkToken(clock(1000 + LINK_LIFETIME_MS), "key", token, "/oauth/start")).toBeUndefined();
			expect(await readLinkToken(clock(1000), "key", token, "/other")).toBeUndefined();
			expect(await readLinkToken(clock(1000), "other-key", token, "/oauth/start")).toBeUndefined();
		});

		it("rejects signed values that are not link claims", async () => {
			await Promise.all(
				["not json", "{}", "null", JSON.stringify({ login: 1, name: "x", path: "/p", expires: 9 })].map(async (value) => {
					const token = await signValue(runtimeEffects.hmac, "key", value);
					expect(await readLinkToken(clock(0), "key", token, "/p"), value).toBeUndefined();
				}),
			);
		});

		it("builds a link with the parameters and the token", async () => {
			const link = new URL(
				await buildLink(clock(0), { key: "key", origin: "https://mcp.example.com", user, path: "/oauth/start", params: { a: "1" } }),
			);
			expect(`${link.origin}${link.pathname}`).toBe("https://mcp.example.com/oauth/start");
			expect(link.searchParams.get("a")).toBe("1");
			expect(await readLinkToken(clock(0), "key", link.searchParams.get("link") ?? "", "/oauth/start")).toEqual(user);
		});
	});
}
