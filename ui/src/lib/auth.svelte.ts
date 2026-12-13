// The session, shared by every component. A .svelte.ts file, so $state is allowed here.
import { clearSession, readSession, writeSession } from "./api";
import type { Session } from "./types";

class Auth {
  current = $state<Session | null>(readSession());

  get signedIn(): boolean {
    return this.current !== null;
  }

  get isAdmin(): boolean {
    return this.current?.role === "admin";
  }

  save(session: Session): void {
    writeSession(session);
    this.current = session;
  }

  drop(): void {
    clearSession();
    this.current = null;
  }
}

export const auth = new Auth();
