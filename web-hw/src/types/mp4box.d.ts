declare module "mp4box" {
  export interface MP4Sample {
    data: Uint8Array;
    cts: number;
    dts: number;
    duration: number;
    timescale: number;
    is_sync: boolean;
  }

  export interface MP4TrackInfo {
    id: number;
    codec: string;
    timescale: number;
    duration: number;
    nb_samples: number;
    video?: {
      width: number;
      height: number;
    };
    audio?: {
      sample_rate: number;
      channel_count: number;
    };
  }

  export interface MP4Info {
    duration: number;
    timescale: number;
    tracks: MP4TrackInfo[];
    videoTracks: MP4TrackInfo[];
    audioTracks: MP4TrackInfo[];
  }

  export interface MP4ArrayBuffer extends ArrayBuffer {
    fileStart: number;
  }

  export class DataStream {
    static BIG_ENDIAN: number;
    buffer: ArrayBuffer;
    constructor(arrayBuffer?: ArrayBuffer, byteOffset?: number, endianness?: number);
  }

  export interface ISOFile {
    onReady: ((info: MP4Info) => void) | null;
    onSamples: ((trackId: number, user: unknown, samples: MP4Sample[]) => void) | null;
    onError: ((err: string) => void) | null;
    appendBuffer(data: MP4ArrayBuffer): number;
    flush(): void;
    setExtractionOptions(trackId: number, user?: unknown, options?: { nbSamples?: number }): void;
    start(): void;
    getTrackById(id: number): {
      mdia: {
        minf: {
          stbl: {
            stsd: {
              entries: Array<{
                avcC?: { write(stream: DataStream): void };
                hvcC?: { write(stream: DataStream): void };
                vpcC?: { write(stream: DataStream): void };
                av1C?: { write(stream: DataStream): void };
              }>;
            };
          };
        };
      };
    };
  }

  export function createFile(): ISOFile;

  const MP4Box: {
    createFile: typeof createFile;
    DataStream: typeof DataStream;
  };
  export default MP4Box;
}
