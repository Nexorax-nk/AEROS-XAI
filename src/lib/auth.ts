export const USERS: Record<string, string> = {
  "user@example.com": "password123",
  "admin@example.com": "adminpass",
};

export function validateCredentials(email: string, password: string): boolean {
  const stored = USERS[email];
  return stored !== undefined && stored === password;
}
