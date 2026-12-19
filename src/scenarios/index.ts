import { Scenario } from './ctx';
import { s01 } from './s01-payment';
import { s02 } from './s02-allocation';
import { s04, s05 } from './s04-admitcards';
import { s07, s16 } from './s07-scanning';
import { s10, s11, s12 } from './s10-scoring';
import { s09 } from './s09-objections';
import { s13 } from './s13-notifications';
import { s03 } from './s03-centre-cancel';
import { p04 } from './p04-random-uploads';
import { s08 } from './s08-review';

export const scenarios: Scenario[] = [s01, s02, s03, s04, s05, s07, s16, s09, s10, s11, s12, s13, s08, p04];
