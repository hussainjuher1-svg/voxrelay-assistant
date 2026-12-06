import Chat from "@/components/chat";

/**
 * R0: a per-request nonce can only be injected into server-rendered HTML, so
 * this page opts out of static prerendering. The CSP is nonce-based
 * (src/middleware.ts) and a static shell would ship scripts without one.
 */
export const dynamic = "force-dynamic";

export default function HomePage() {
  return <Chat />;
}
