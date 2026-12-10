import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { hashPassword, validatePassword } from "@/lib/auth-helpers";
import { sessionCache } from "@/lib/api-middleware";

export async function POST(request) {
  try {
    // Verify admin secret
    const authHeader = request.headers.get("authorization") || "";
    const secret = authHeader.replace("Bearer ", "").trim();

    if (!secret || secret !== process.env.ADMIN_SECRET) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { email, newPassword } = await request.json();

    if (!email || !validatePassword(newPassword)) {
      return NextResponse.json(
        { error: "Valid email and password (8-128 chars) required" },
        { status: 400 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      select: { id: true },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Fetch all active access tokens before deleting — needed to evict cache
    const sessions = await prisma.session.findMany({
      where:  { userId: user.id },
      select: { accessToken: true },
    });

    const passwordHash = await hashPassword(newPassword);

    // Update password + invalidate all sessions in DB
    await prisma.user.update({
      where: { id: user.id },
      data:  { passwordHash },
    });

    await prisma.session.deleteMany({
      where: { userId: user.id },
    });

    // Evict all tokens from in-process session cache immediately
    // Without this, revoked tokens remain valid in cache for up to 14 minutes
    for (const { accessToken } of sessions) {
      sessionCache.delete(accessToken);
    }

    return NextResponse.json({ ok: true, message: "Password reset. All sessions revoked." });
  } catch (e) {
    console.error("[admin/reset-password]", e);
    return NextResponse.json({ error: "Reset failed" }, { status: 500 });
  }
}
