import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import {
  getStorageAdapter,
  getStorageDriver,
  resolvePublicMediaUrl,
} from "@/lib/storage/adapter";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ articleSlug: string }> },
) {
  const { articleSlug } = await params;
  const article = await prisma.article.findUnique({
    where: { slug: articleSlug },
    include: {
      files: {
        where: { type: "COVER_IMAGE" },
        include: { storedFile: true },
        take: 1,
      },
    },
  });

  if (!article || !article.isPublished) {
    return NextResponse.json(
      { error: "Article cover unavailable." },
      { status: 404 },
    );
  }

  if (article.files.length > 0 && article.files[0].storedFile) {
    const file = article.files[0].storedFile;
    if (file.bucket !== "published-articles") {
      return NextResponse.json(
        { error: "Cover unavailable." },
        { status: 404 },
      );
    }

    const storage = getStorageAdapter();
    if (getStorageDriver() === "local") {
      const publicUrl = storage.getPublicUrl(file.bucket, file.objectPath);
      return NextResponse.redirect(new URL(publicUrl, request.url));
    }

    const signedUrl = await storage.createSignedUrl(
      file.bucket,
      file.objectPath,
      3600,
    );

    if (!signedUrl) {
      return NextResponse.json(
        { error: "Cover unavailable." },
        { status: 404 },
      );
    }
    return NextResponse.redirect(signedUrl);
  }

  const resolvedCover = resolvePublicMediaUrl(article.coverImageUrl);
  if (resolvedCover) {
    return NextResponse.redirect(new URL(resolvedCover, request.url));
  }

  return NextResponse.json(
    { error: "No cover page found for this article." },
    { status: 404 },
  );
}
