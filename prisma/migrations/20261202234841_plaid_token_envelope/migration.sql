-- AlterTable
ALTER TABLE "PlaidItem" ADD COLUMN     "encryptedDataKey" TEXT,
ADD COLUMN     "tokenKeyVersion" INTEGER NOT NULL DEFAULT 1;
