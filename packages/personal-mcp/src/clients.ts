import { type ClientInfo, type GrantSummary, type ListOptions, type ListResult } from "@cloudflare/workers-oauth-provider";
import { err, ok, type Result } from "./result.js";

/** The parts of the OAuth provider's helpers used to list and revoke clients. */
export interface ClientStore {
	readonly listClients: (options?: ListOptions) => Promise<ListResult<ClientInfo>>;
	readonly listUserGrants: (userId: string, options?: ListOptions) => Promise<ListResult<GrantSummary>>;
	readonly revokeGrant: (grantId: string, userId: string) => Promise<void>;
	readonly deleteClient: (clientId: string) => Promise<void>;
}

/** One grant: a user's approval of a client. */
export interface ClientGrant {
	readonly login: string;
	/** When the user approved the client, in milliseconds since the Unix epoch. */
	readonly createdAt: number;
}

/** A registered MCP client and the users who approved it. */
export interface ConnectedClient {
	readonly clientId: string;
	readonly name: string | undefined;
	/** When the client registered, in milliseconds since the Unix epoch. */
	readonly registeredAt: number | undefined;
	readonly redirectUris: readonly string[];
	readonly grants: readonly ClientGrant[];
}

/** Lists and revokes the MCP clients connected to the server. */
export interface ClientDirectory {
	readonly list: () => Promise<readonly ConnectedClient[]>;
	/** Revokes every grant of the client and deletes it. Its tokens stop working at once. */
	readonly revoke: (clientId: string) => Promise<Result<{ readonly revokedGrants: number }>>;
}

/** Reads every page of a paginated list. */
async function readAll<T>(list: (options: ListOptions) => Promise<ListResult<T>>, cursor?: string): Promise<readonly T[]> {
	const page = await list(cursor === undefined ? {} : { cursor });
	if (!page.cursor) {
		return page.items;
	}
	const rest = await readAll(list, page.cursor);
	return [...page.items, ...rest];
}

/** Times from the provider are in seconds; this package uses milliseconds. */
const toMs = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000);

/** The clients and grants stored by the OAuth provider, for the users on `users`. */
export function oauthClientDirectory(store: ClientStore, users: readonly string[]): ClientDirectory {
	const clients = () => readAll((options) => store.listClients(options));
	const grants = async () => {
		const perUser = await Promise.all(users.map((user) => readAll((options) => store.listUserGrants(user, options))));
		return perUser.flat();
	};
	return {
		list: async () => {
			const [allClients, allGrants] = await Promise.all([clients(), grants()]);
			return allClients.map((client) => ({
				clientId: client.clientId,
				name: client.clientName,
				registeredAt: toMs(client.registrationDate),
				redirectUris: client.redirectUris,
				grants: allGrants
					.filter((grant) => grant.clientId === client.clientId)
					.map((grant) => ({ login: grant.userId, createdAt: toMs(grant.createdAt) ?? 0 })),
			}));
		},
		revoke: async (clientId) => {
			const registered = await clients();
			if (registered.every((client) => client.clientId !== clientId)) {
				return err(`No client with the ID "${clientId}".`);
			}
			const all = await grants();
			const revoked = all.filter((grant) => grant.clientId === clientId);
			await Promise.all(revoked.map((grant) => store.revokeGrant(grant.id, grant.userId)));
			await store.deleteClient(clientId);
			return ok({ revokedGrants: revoked.length });
		},
	};
}

/** Used where there is no OAuth provider, such as the local server: no clients. */
export const emptyClientDirectory: ClientDirectory = {
	/** Returns no clients. */
	list: () => Promise.resolve([]),
	/** Fails: there is no client to revoke. */
	revoke: (clientId) => Promise.resolve(err(`No client with the ID "${clientId}".`)),
};

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;

	/** Two items per page, to cover pagination. */
	const page = <T>(items: readonly T[], options?: ListOptions): ListResult<T> => {
		const start = Number(options?.cursor ?? 0);
		const next = start + 2;
		return { items: items.slice(start, next), ...(next < items.length && { cursor: String(next) }) };
	};

	const fakeStore = () => {
		const clients: readonly ClientInfo[] = ["a", "b", "c"].map((id) => ({
			clientId: id,
			clientName: `Client ${id}`,
			redirectUris: [`https://${id}.example/cb`],
			registrationDate: 10,
			tokenEndpointAuthMethod: "none",
		}));
		const grants: readonly GrantSummary[] = [
			{ id: "g1", clientId: "a", userId: "octocat", scope: [], metadata: {}, createdAt: 20 },
			{ id: "g2", clientId: "a", userId: "monalisa", scope: [], metadata: {}, createdAt: 30 },
			{ id: "g3", clientId: "b", userId: "octocat", scope: [], metadata: {}, createdAt: 40 },
		];
		const revokeGrant = vi.fn<ClientStore["revokeGrant"]>(() => Promise.resolve());
		const deleteClient = vi.fn<ClientStore["deleteClient"]>(() => Promise.resolve());
		const store: ClientStore = {
			listClients: (options) => Promise.resolve(page(clients, options)),
			listUserGrants: (userId, options) => Promise.resolve(page(grants.filter((grant) => grant.userId === userId), options)),
			revokeGrant,
			deleteClient,
		};
		return { store, revokeGrant, deleteClient };
	};

	describe("oauthClientDirectory", () => {
		it("lists every client with the grants of allowed users", async () => {
			const { store } = fakeStore();
			const clients = await oauthClientDirectory(store, ["octocat", "monalisa"]).list();
			expect(clients.map((client) => client.clientId)).toEqual(["a", "b", "c"]);
			expect(clients[0]).toEqual({
				clientId: "a",
				name: "Client a",
				registeredAt: 10_000,
				redirectUris: ["https://a.example/cb"],
				grants: [
					{ login: "octocat", createdAt: 20_000 },
					{ login: "monalisa", createdAt: 30_000 },
				],
			});
			expect(clients[2]?.grants).toEqual([]);
		});

		it("revokes the grants of one client and deletes it", async () => {
			const { store, revokeGrant, deleteClient } = fakeStore();
			expect(await oauthClientDirectory(store, ["octocat", "monalisa"]).revoke("a")).toEqual(ok({ revokedGrants: 2 }));
			expect(revokeGrant.mock.calls).toEqual([
				["g1", "octocat"],
				["g2", "monalisa"],
			]);
			expect(deleteClient.mock.calls).toEqual([["a"]]);
		});

		it("refuses an unknown client", async () => {
			const { store, deleteClient } = fakeStore();
			expect(await oauthClientDirectory(store, ["octocat"]).revoke("zzz")).toEqual(err('No client with the ID "zzz".'));
			expect(deleteClient).not.toHaveBeenCalled();
		});
	});

	it("has no clients without an OAuth provider", async () => {
		expect(await emptyClientDirectory.list()).toEqual([]);
		const revoked = await emptyClientDirectory.revoke("a");
		expect(revoked.ok).toBe(false);
	});
}
