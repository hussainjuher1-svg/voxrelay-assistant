import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "VoxRelay Assistant",
  description:
    "AI helper for the VoxRelay remote-interpreting operations platform",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
