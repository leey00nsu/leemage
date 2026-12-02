CREATE TABLE "BulkUploadItem" (
    "projectId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    CONSTRAINT "BulkUploadItem_pkey" PRIMARY KEY ("projectId", "itemId"),
    CONSTRAINT "BulkUploadItem_projectId_fkey" FOREIGN KEY ("projectId")
        REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "UploadConfirmation" (
    "fileId" TEXT NOT NULL,
    "sourceRevision" TEXT NOT NULL,
    "variants" JSONB NOT NULL,
    CONSTRAINT "UploadConfirmation_pkey" PRIMARY KEY ("fileId"),
    CONSTRAINT "UploadConfirmation_fileId_fkey" FOREIGN KEY ("fileId")
        REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
