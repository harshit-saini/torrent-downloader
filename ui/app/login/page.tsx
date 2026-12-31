import { redirect } from "next/navigation";
import { configError, isSignedIn } from "@/lib/session";
import { LoginForm } from "./login-form";

// Reads the environment on each request, so a corrected variable takes effect.
export const dynamic = "force-dynamic";

export default async function Login() {
  if (await isSignedIn()) redirect("/");
  const problem = configError();
  return (
    <main className="login">
      <div className="login-content">
        <h1>Torrents</h1>
        {problem ? <p>{problem}</p> : <LoginForm />}
      </div>
    </main>
  );
}
