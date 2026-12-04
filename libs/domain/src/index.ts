// Pure domain logic (no I/O): shared by the services that own it, the simulators that generate data
// for it, and the unit/property tests. Each module is owned by one service.
export * from './scoring';
export * from './normalisation';
export * from './ranking';
export * from './omr';
export * from './allocation';
export * from './selection';
