import React, { useState } from "react";
import Sidebar from "./Sidebar";
import Navbar from "./Navbar";
import CycleCountdownBanner from "@/components/cycle/CycleCountdownBanner";

interface LayoutProps {
  children: React.ReactNode;
}

const Layout: React.FC<LayoutProps> = ({ children }) => {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="flex h-screen overflow-hidden text-gray-900 bg-gray-100">
      <Sidebar open={menuOpen} onClose={() => setMenuOpen(false)} />
      <div className="flex flex-col flex-1 h-full overflow-hidden min-w-0">
        <Navbar onMenuClick={() => setMenuOpen(true)} />
        <CycleCountdownBanner />
        <main className="flex-1 overflow-y-auto p-3 sm:p-6">{children}</main>
      </div>
    </div>
  );
};

export default Layout;
