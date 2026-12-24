import Link from "next/link";
import { LOGIN_URL } from "@/lib/app-routes";
import { MobileNavMenu } from "@/app/_components/mobile-nav-menu";

const navItems = [
  { href: "/#how-it-works", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/docs", label: "Docs" },
  { href: "/blog", label: "Blog" },
];

export default function MarketingNav() {
  return (
    <nav className="w-full border-b border-[#e8e4de] bg-white">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
        <Link href="/" className="text-xl font-bold tracking-tight text-[#1a1a2e]">
          Ships <span className="text-[#0d9488]">Itself</span>
        </Link>

        <div className="hidden items-center gap-8 md:flex">
          {navItems.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="text-sm font-medium text-[#6b6560] transition-colors hover:text-[#1a1a2e]"
            >
              {item.label}
            </Link>
          ))}
        </div>

        <div className="flex items-center gap-2.5">
          <Link
            href={LOGIN_URL}
            className="hidden text-sm font-medium text-[#6b6560] transition-colors hover:text-[#1a1a2e] md:inline"
          >
            Log in
          </Link>
          <Link
            href={LOGIN_URL}
            className="rounded-lg bg-[#0d9488] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#0d9488]/90"
          >
            Get Started
          </Link>
          <MobileNavMenu
            items={[...navItems, { href: LOGIN_URL, label: "Log in" }]}
            cta={{ href: LOGIN_URL, label: "Get Started Free" }}
            breakpointClass="md:hidden"
          />
        </div>
      </div>
    </nav>
  );
}
