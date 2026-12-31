"use server";

import { redirect } from "next/navigation";
import { endSession, isPassword, startSession } from "@/lib/session";

export async function signIn(_: string | null, form: FormData): Promise<string | null> {
  if (!isPassword(String(form.get("password") ?? ""))) {
    // Slows down guessing. The minimum password length does the real work.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return "That password is not right.";
  }
  await startSession();
  redirect("/");
}

export async function signOut() {
  await endSession();
  redirect("/login");
}
