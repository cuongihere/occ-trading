import {parentPort,workerData} from 'node:worker_threads';
import {readAllTimeOCCPnl} from './binance-live-stats.mjs';

parentPort.postMessage(readAllTimeOCCPnl(workerData));
