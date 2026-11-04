-- Hydra gets its own database; Thermis owns `thermis`. Separate databases keep Hydra
-- migrations and Thermis (Prisma) migrations fully independent.
CREATE DATABASE hydra OWNER thermis;
