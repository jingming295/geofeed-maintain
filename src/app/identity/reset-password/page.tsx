"use client";

import { useEffect } from "react";

export default function Page() {
  useEffect(() => {
    window.location.replace(
      `/identity/login?mode=reset-password${window.location.hash}`,
    );
  }, []);
  return null;
}
