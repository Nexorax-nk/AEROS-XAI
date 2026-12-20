import { NextRequest, NextResponse } from "next/server";

// Dummy in‑memory user store (for illustration only)
const USERS: Record<string, string> = {
  "user@example.com": "password123",
  "admin@example.com": "adminpass",
};

export async function POST(req: NextRequest) {
  try {
    const { email, password } = await req.json();
    if (!email || !password) {
      return NextResponse.json({ error: "Email and password required" }, { status: 400 });
    }

    const storedPassword = USERS[email];
    if (storedPassword && storedPassword === password) {
      // In a real app you would issue a JWT or session cookie here
      return NextResponse.json({ success: true, message: "Authenticated" });
    }

    return NextResponse.json({ success: false, error: "Invalid credentials" }, { status: 401 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Internal error";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
