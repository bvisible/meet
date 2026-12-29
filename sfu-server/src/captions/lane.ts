// //// Neoffice — added file (no upstream equivalent)
// Live captions: a lane to an engine, shared by every room of this SFU. At most
// `width` calls at once, the others wait in order.

export class Lane {
	private readonly width: number;
	private running = 0;
	private readonly waiting: Array<() => void> = [];

	constructor(width: number) {
		this.width = width;
	}

	/** True when a call would start at once. */
	get free(): boolean {
		return this.running < this.width && this.waiting.length === 0;
	}

	async run<T>(work: () => Promise<T>): Promise<T> {
		if (this.running >= this.width) {
			// the one that ends hands its place over: `running` does not move
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		} else {
			this.running++;
		}
		try {
			return await work();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.running--;
		}
	}
}
