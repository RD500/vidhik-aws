import {
  TextractClient,
  DetectDocumentTextCommand,
  StartDocumentTextDetectionCommand,
  GetDocumentTextDetectionCommand,
} from "@aws-sdk/client-textract";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { s3Bucket } from "@/ai/s3";

const region = (process.env.AWS_REGION ?? 'us-east-1').trim();
const textract = new TextractClient({ region });
const s3Client = new S3Client({ region });

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPdfKey(key: string) {
  return key.toLowerCase().endsWith(".pdf");
}

function isTextFile(key: string) {
  const lower = key.toLowerCase();
  return lower.endsWith(".txt") || 
         lower.endsWith(".text") || 
         lower.endsWith(".md") || 
         lower.endsWith(".json") ||
         lower.endsWith(".xml") ||
         lower.endsWith(".csv");
}

async function readTextFromS3(key: string): Promise<string> {
  console.log('[textract:readTextFromS3] reading text file directly from S3 — key:', key);
  if (!s3Bucket) throw new Error("Missing S3_BUCKET env var");
  
  try {
    const response = await s3Client.send(
      new GetObjectCommand({
        Bucket: s3Bucket,
        Key: key,
      })
    );
    
    const bodyString = await response.Body?.transformToString('utf-8');
    console.log('[textract:readTextFromS3] text file read successfully — length:', bodyString?.length);
    return bodyString || '';
  } catch (err) {
    console.error('[textract:readTextFromS3] failed to read text file:', err);
    throw err;
  }
}

export async function extractTextFromS3Object(key: string) {
  console.log('[textract:extractTextFromS3Object] called — key:', key);
  console.log('[textract:extractTextFromS3Object] s3Bucket:', s3Bucket ?? 'NOT SET');
  if (!s3Bucket) throw new Error("Missing S3_BUCKET env var");

  // Handle plain text files by reading directly from S3
  if (isTextFile(key)) {
    console.log('[textract:extractTextFromS3Object] detected text file — reading directly from S3');
    return await readTextFromS3(key);
  }

  if (isPdfKey(key)) {
    console.log('[textract:extractTextFromS3Object] detected PDF — using async StartDocumentTextDetection');
    let start;
    try {
      start = await textract.send(
        new StartDocumentTextDetectionCommand({
          DocumentLocation: { S3Object: { Bucket: s3Bucket, Name: key } },
        })
      );
      console.log('[textract:extractTextFromS3Object] StartDocumentTextDetection succeeded — JobId:', start.JobId);
    } catch (err) {
      console.error('[textract:extractTextFromS3Object] StartDocumentTextDetection failed:', err);
      throw err;
    }

    const jobId = start.JobId;
    if (!jobId) throw new Error("Textract did not return a JobId");

    // Simple polling loop. For production, consider SNS + async handling.
    let nextToken: string | undefined;
    const lines: string[] = [];

    // Wait for completion.
    for (let attempt = 0; attempt < 60; attempt++) {
      console.log(`[textract:extractTextFromS3Object] polling attempt ${attempt + 1}/60 — jobId: ${jobId}`);
      const result = await textract.send(
        new GetDocumentTextDetectionCommand({ JobId: jobId, NextToken: nextToken })
      );

      const status = result.JobStatus;
      console.log('[textract:extractTextFromS3Object] job status:', status);
      if (status === "IN_PROGRESS") {
        await sleep(1000);
        continue;
      }
      if (status !== "SUCCEEDED") {
        console.error('[textract:extractTextFromS3Object] job failed with status:', status);
        throw new Error(`Textract job failed: ${status ?? "UNKNOWN"}`);
      }

      // Collect all pages.
      console.log('[textract:extractTextFromS3Object] job SUCCEEDED — collecting pages...');
      nextToken = undefined;
      let pageToken: string | undefined = undefined;
      do {
        const page = await textract.send(
          new GetDocumentTextDetectionCommand({ JobId: jobId, NextToken: pageToken })
        );
        const pageLines = (page.Blocks ?? []).filter(b => b.BlockType === 'LINE' && b.Text);
        console.log('[textract:extractTextFromS3Object] page fetched — line blocks:', pageLines.length, '— nextToken present:', !!page.NextToken);
        pageLines.forEach((b) => {
          if (b.BlockType === "LINE" && b.Text) lines.push(b.Text);
        });
        pageToken = page.NextToken;
      } while (pageToken);

      console.log('[textract:extractTextFromS3Object] all pages collected — total lines:', lines.length);
      break;
    }

    const output = lines.join("\n").trim();
    console.log('[textract:extractTextFromS3Object] PDF extraction complete — output length:', output.length);
    return output;
  }

  console.log('[textract:extractTextFromS3Object] detected image/non-PDF — using sync DetectDocumentText');
  let detected;
  try {
    detected = await textract.send(
      new DetectDocumentTextCommand({
        Document: { S3Object: { Bucket: s3Bucket, Name: key } },
      })
    );
    console.log('[textract:extractTextFromS3Object] DetectDocumentText succeeded — total blocks:', detected.Blocks?.length);
  } catch (err) {
    console.error('[textract:extractTextFromS3Object] DetectDocumentText failed:', err);
    throw err;
  }

  const lines = (detected.Blocks ?? [])
    .filter((b) => b.BlockType === "LINE" && b.Text)
    .map((b) => b.Text as string);

  const output = lines.join("\n").trim();
  console.log('[textract:extractTextFromS3Object] image extraction complete — lines:', lines.length, '— output length:', output.length);
  return output;
}
