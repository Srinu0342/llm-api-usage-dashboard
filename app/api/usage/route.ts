import { NextResponse } from "next/server";
import { buildUsageReport } from "@/lib/claude-sessions";

export const dynamic = "force-dynamic";

export async function GET() {
  const report = await buildUsageReport();
  return NextResponse.json(report);
}
