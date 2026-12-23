import { useEffect, useState } from "react";
import axios from "@/api/axios";
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
} from "@tanstack/react-table";

import toast from "react-hot-toast";
import type { MemberSummary } from "@/types/transactions";
import { transactionColumns } from "@/utils/columns/transactionsColumns";

export default function Transactions() {
  const [data, setData] = useState<MemberSummary[]>([]);

  useEffect(() => {
    axios
      .get("/transactions/summary")
      .then((res) => setData(res.data))
      .catch((err) => {
        console.error("Failed to fetch transaction summary:", err.message);
        toast.error("Could not load transaction summary");
      });
  }, []);

  const table = useReactTable({
    data,
    columns: transactionColumns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
        <h1 className="text-2xl font-bold">Transaction Summary</h1>
        <span className="inline-flex items-center gap-1.5 self-start sm:self-auto px-3 py-1.5 rounded-full bg-blue-50 text-blue-700 text-xs font-semibold border border-blue-100">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-3.5 w-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
            />
          </svg>
          Read-only · Immutable
        </span>
      </div>

      <div className="mb-4 p-3 bg-gray-50 border border-gray-200 rounded-xl">
        <p className="text-xs sm:text-sm text-gray-600">
          Records shown here are permanent. Transactions cannot be edited or
          deleted from this screen — they are only created through verified
          member activity (USSD). Cycle changes never remove past entries.
        </p>
      </div>

      <div className="p-4 overflow-x-auto bg-white rounded shadow">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-100">
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>
                {group.headers.map((header) => (
                  <th key={header.id} className="px-4 py-2 text-left">
                    {flexRender(
                      header.column.columnDef.header,
                      header.getContext()
                    )}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr key={row.id} className="border-t hover:bg-gray-50">
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id} className="px-4 py-2">
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
