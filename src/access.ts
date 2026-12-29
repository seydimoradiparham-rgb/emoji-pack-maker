import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";

export const OWNER_ID = 7311727652;

export class AccessControl extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/check") {
      const userId = Number(url.searchParams.get("userId"));
      if (!Number.isSafeInteger(userId) || userId <= 0) return Response.json({ allowed: false }, { status: 400 });
      if (userId === OWNER_ID) return Response.json({ allowed: true, owner: true });
      const users = await this.ctx.storage.get<number[]>("allowedUsers") ?? [];
      return Response.json({ allowed: users.includes(userId), owner: false });
    }

    if (request.method === "GET" && url.pathname === "/users") {
      const users = await this.ctx.storage.get<number[]>("allowedUsers") ?? [];
      return Response.json({ users: [...users].sort((a, b) => a - b) });
    }

    if (request.method === "POST" && (url.pathname === "/allow" || url.pathname === "/deny")) {
      const body = await request.json() as { actorId?: number; userId?: number };
      if (body.actorId !== OWNER_ID) return new Response("Forbidden", { status: 403 });
      if (!Number.isSafeInteger(body.userId) || (body.userId ?? 0) <= 0) {
        return Response.json({ ok: false, error: "Invalid user ID" }, { status: 400 });
      }
      if (body.userId === OWNER_ID) return Response.json({ ok: false, error: "Owner access is permanent" }, { status: 400 });
      const users = new Set(await this.ctx.storage.get<number[]>("allowedUsers") ?? []);
      if (url.pathname === "/allow") users.add(body.userId);
      else users.delete(body.userId);
      await this.ctx.storage.put("allowedUsers", [...users]);
      return Response.json({ ok: true, users: [...users] });
    }

    return new Response("Not found", { status: 404 });
  }
}
