import { Link, useLocation } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";

const adminNavItems = [
  { label: "Dashboard", path: "/" },
  { label: "Members", path: "/members" },
  { label: "Transactions", path: "/transactions" },
  { label: "Disputes", path: "/disputes" },
  { label: "Payouts", path: "/payouts" },
  { label: "Settings", path: "/settings" },
];
const superadminNavItems = [
  { label: "Dashboard", path: "/" },
  { label: "Village Banks", path: "/village-banks" },
];

interface SidebarProps {
  open?: boolean;
  onClose?: () => void;
}

export default function Sidebar({ open, onClose }: SidebarProps) {
  const location = useLocation();
  const { admin } = useAuth();
  const navItems =
    admin?.role === "superadmin" ? superadminNavItems : adminNavItems;

  // Mobile: fixed drawer (hidden unless open). Desktop: always visible.
  return (
    <>
      {/* Backdrop — mobile only */}
      {open && (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={onClose}
          aria-hidden
        />
      )}

      <aside
        className={`w-64 h-full overflow-y-auto text-white shadow-lg bg-primary flex flex-col
          fixed inset-y-0 left-0 z-50 transform transition-transform duration-200
          lg:relative lg:z-auto lg:translate-x-0
          ${open ? "translate-x-0" : "-translate-x-full lg:translate-x-0"}`}
      >
        {/* Logo */}
        <div className="flex flex-col items-center p-6 border-b border-blue-800">
          <img
            src="/mkhondeChain.webp"
            alt="MkhondeChain Logo"
            className="h-12 mb-2"
          />
          <span className="text-xl font-bold">MkhondeChain</span>
        </div>

        {/* Nav */}
        <nav className="p-4 space-y-2 flex-1">
          {navItems.map((item) => (
            <Link
              key={item.path}
              to={item.path}
              onClick={onClose}
              className={`block px-4 py-2 rounded hover:bg-accent transition ${
                location.pathname === item.path ? "bg-accent font-semibold" : ""
              }`}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        {/* Footer */}
        <div className="p-4 border-t border-blue-800 space-y-1">
          {admin?.role !== "superadmin" && admin?.groupId && (
            <p className="text-[10px] text-blue-300 text-center break-all">
              Group ID: {admin.groupId}
            </p>
          )}
          <p className="text-xs text-blue-300 text-center">MkhondeChain v1.0</p>
        </div>
      </aside>
    </>
  );
}
