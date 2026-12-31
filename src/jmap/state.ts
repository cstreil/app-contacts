import { readAreaState, type AreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext } from "@mailflare/plugin-sdk/host/lib/jmap/area";

/** The contacts area state, memoised per request for read-only calls. */
export async function contactsAreaState(ctx: JmapAreaContext): Promise<AreaState> {
	if (ctx.memo) {
		const key = "contacts:areaState";
		const memo = ctx.memo;
		if (!memo[key]) memo[key] = readAreaState(ctx.env, "contacts", ctx.userId);
		return (await memo[key]) as AreaState;
	}
	return readAreaState(ctx.env, "contacts", ctx.userId);
}

export async function contactsStateToken(ctx: JmapAreaContext): Promise<string> {
	return (await contactsAreaState(ctx)).state;
}

export async function contactsStates(ctx: JmapAreaContext): Promise<Record<string, string>> {
	const token = await contactsStateToken(ctx);
	return { AddressBook: token, ContactCard: token };
}
