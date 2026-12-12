/** Session identity shared by HTTP and RPC authorization. */
export type GetSession = (headers: Headers) => Promise<{
  user: { id: string; role?: string | null; email?: string | null; name?: string | null };
} | null>;
