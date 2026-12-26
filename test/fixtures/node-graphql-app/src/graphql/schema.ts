import { builder } from './builder.js';
import './types/book.js';
import './types/loan.js';
import './types/member.js';

export const schema = builder.toSchema();
