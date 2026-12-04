"use client";

import { useState, type ReactNode } from "react";
import Sidebar from "@/components/layout/sidebar";
import MobileSidebar from "@/components/layout/mobile-sidebar";
import Navbar from "@/components/layout/navbar";
import AssistantChatWidget from "@/components/assistant/chat-widget";
import { DashboardUserProvider, type DashboardUser } from "@/components/dashboard/user-context";

function DashboardBg() {
  return (
    <div className="fixed inset-0 pointer-events-none overflow-hidden bg-black">
      {/* Lightweight CSS ambient gradients instead of streaming/decoding a background video on every page */}
      <div
        className="absolute -top-40 -left-32 w-[560px] h-[560px] rounded-full opacity-25 blur-3xl"
        style={{ background: "radial-gradient(circle, rgba(59,130,246,0.45) 0%, transparent 70%)" }}
      />
      <div
        className="absolute -bottom-48 -right-32 w-[520px] h-[520px] rounded-full opacity-20 blur-3xl"
        style={{ background: "radial-gradient(circle, rgba(99,102,241,0.4) 0%, transparent 70%)" }}
      />
    </div>
  );
}

export function DashboardLayoutClient({
  children,
  initialUser = null,
}: {
  children: ReactNode;
  initialUser?: DashboardUser | null;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  return (
    <DashboardUserProvider initialUser={initialUser}>
      <div className="min-h-screen bg-black relative">
        <DashboardBg />
        <Sidebar collapsed={sidebarCollapsed} onToggle={() => setSidebarCollapsed((prev) => !prev)} />
        <MobileSidebar open={mobileOpen} onClose={() => setMobileOpen(false)} />
        <Navbar onMenuToggle={() => setMobileOpen((prev) => !prev)} />
        <main
          className={`relative z-10 pt-20 px-4 sm:px-6 md:px-8 pb-12 transition-all duration-200 ${
            sidebarCollapsed ? "md:pl-[5rem]" : "md:pl-60"
          }`}
        >
          {children}
        </main>
        <AssistantChatWidget />
      </div>
    </DashboardUserProvider>
  );
}
