import { redirect } from "next/navigation";
import { Downloads } from "@/components/downloads";
import { isSignedIn } from "@/lib/session";
import { signOut } from "./login/actions";

export default async function Home() {
  if (!(await isSignedIn())) redirect("/login");
  return (
    <Downloads
      signOut={
        <form action={signOut}>
          <button className="quiet-button on-band">Sign out</button>
        </form>
      }
    />
  );
}
