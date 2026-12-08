import type { ApolloDriverConfig } from '@nestjs/apollo';

/**
 * GraphiQL y la introspección sólo existen fuera de producción: el esquema no se
 * anuncia a clientes anónimos y la interfaz de exploración no se sirve.
 */
export function graphqlExposure(environment: string | undefined = process.env.NODE_ENV): Pick<ApolloDriverConfig, 'graphiql' | 'introspection'> {
  const development = environment !== 'production';
  return { graphiql: development, introspection: development };
}
