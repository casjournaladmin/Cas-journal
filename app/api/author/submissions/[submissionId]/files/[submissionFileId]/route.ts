import { NextResponse } from "next/server";

import {
  getAuthorizedSubmissionFile,
  serveAuthorizedPrivateFile,
} from "@/lib/storage/access";

export async function GET(
  _request: Request,
  {
    params,
  }: {
    params: Promise<{ submissionId: string; submissionFileId: string }>;
  },
) {
  const { submissionId, submissionFileId } = await params;
  try {
    const storedFile = await getAuthorizedSubmissionFile(
      submissionFileId,
      submissionId,
    );
    return serveAuthorizedPrivateFile({
      bucket: storedFile.bucket,
      objectPath: storedFile.objectPath,
      originalFileName: storedFile.originalFileName,
      mimeType: storedFile.mimeType,
      expiresInSeconds: 60,
    });
  } catch {
    return NextResponse.json({ error: "File unavailable." }, { status: 404 });
  }
}
