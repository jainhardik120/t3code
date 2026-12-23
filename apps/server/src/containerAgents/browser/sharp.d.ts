// Installed only in the browser image, which is where these files run.
declare module "sharp" {
  interface Sharp {
    metadata(): Promise<{ readonly width?: number; readonly height?: number }>;
    greyscale(): Sharp;
    resize(options: {
      readonly width?: number;
      readonly height?: number;
      readonly fit?: "fill" | "inside";
      readonly withoutEnlargement?: boolean;
    }): Sharp;
    jpeg(options: { readonly quality: number }): Sharp;
    raw(): Sharp;
    toBuffer(): Promise<Buffer>;
  }
  export default function sharp(input: Buffer): Sharp;
}
