"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { AuthPanel } from "@/components/AuthPanel";
import { loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import { Card, CardContent } from "@/components/ui/card";

export default function LoginPage() {
  const router = useRouter();

  useEffect(() => {
    if (loadCloudSession()) router.replace("/app");
  }, [router]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-12">
      <Card className="w-full max-w-sm">
        <CardContent className="p-6">
          <AuthPanel
            onSuccess={(session) => {
              saveCloudSession(session);
              router.replace("/app");
            }}
          />
        </CardContent>
      </Card>

      <Link href="/" className="mt-6 text-caption text-muted-foreground hover:text-foreground">
        返回官网
      </Link>
    </div>
  );
}
