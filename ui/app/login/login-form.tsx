"use client";

import { useActionState } from "react";
import { signIn } from "./actions";

export function LoginForm() {
  const [error, action, pending] = useActionState(signIn, null);
  return (
    <form action={action}>
      <label htmlFor="password">Password</label>
      <div className="field-row">
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          aria-describedby={error ? "login-error" : undefined}
        />
        <button className="main-button" disabled={pending}>
          {pending ? "Signing in" : "Sign in"}
        </button>
      </div>
      {error && (
        <p id="login-error" className="band-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
