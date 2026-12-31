import type { Metadata, Viewport } from "next";
import { Archivo } from "next/font/google";
import "./globals.css";

// The width axis lets long torrent names run narrow and percentages run wide.
const archivo = Archivo({ subsets: ["latin", "latin-ext"], axes: ["wdth"], variable: "--archivo" });

export const metadata: Metadata = {
  title: "Torrents",
  description: "Download torrents to your S3 bucket.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#07363a" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={archivo.variable}>
      <body>{children}</body>
    </html>
  );
}
