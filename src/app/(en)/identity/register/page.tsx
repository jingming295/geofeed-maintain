import { redirect } from "next/navigation";

export default function Page() {
  redirect("/identity/login?mode=register");
}
