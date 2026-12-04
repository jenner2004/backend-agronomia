import { BadRequestException, ValidationError } from '@nestjs/common';

/**
 * class-validator responde en inglés cuando una regla no tiene `message` propio
 * («cantidad_usada must not be less than 0»). Esto traduce esos mensajes por
 * defecto; los que ya se escribieron en español se dejan tal cual.
 */

const campo = (propiedad: string) => `«${propiedad.replace(/_/g, ' ')}»`;
const numero = (texto: string) => texto.match(/-?\d+(\.\d+)?/)?.[0] ?? '';

const TRADUCCIONES: Record<string, (c: string, original: string) => string> = {
  min: (c, o) => `${c} no puede ser menor que ${numero(o)}`,
  max: (c, o) => `${c} no puede ser mayor que ${numero(o)}`,
  isInt: (c) => `${c} debe ser un número entero`,
  isNumber: (c) => `${c} debe ser un número`,
  isPositive: (c) => `${c} debe ser mayor que 0`,
  isString: (c) => `${c} debe ser texto`,
  isBoolean: (c) => `${c} debe ser sí o no (true/false)`,
  isArray: (c) => `${c} debe ser una lista`,
  isNotEmpty: (c) => `${c} es obligatorio`,
  isDefined: (c) => `${c} es obligatorio`,
  isDateString: (c) => `${c} debe ser una fecha válida (AAAA-MM-DD)`,
  isISO8601: (c) => `${c} debe ser una fecha válida (AAAA-MM-DD)`,
  isDate: (c) => `${c} debe ser una fecha válida`,
  isIn: (c, o) => `${c} debe ser uno de estos valores: ${o.split(':').pop()?.trim() ?? ''}`,
  isEnum: (c, o) => `${c} debe ser uno de estos valores: ${o.split(':').pop()?.trim() ?? ''}`,
  isEmail: (c) => `${c} debe ser un correo válido`,
  isUUID: (c) => `${c} debe ser un identificador UUID válido`,
  maxLength: (c, o) => `${c} admite como máximo ${numero(o)} caracteres`,
  minLength: (c, o) => `${c} debe tener al menos ${numero(o)} caracteres`,
  arrayMinSize: (c, o) => `${c} debe tener al menos ${numero(o)} elementos`,
  arrayMaxSize: (c, o) => `${c} admite como máximo ${numero(o)} elementos`,
  arrayNotEmpty: (c) => `${c} no puede estar vacío`,
  matches: (c) => `${c} no tiene el formato correcto`,
  isObject: (c) => `${c} debe ser un objeto`,
  whitelistValidation: (c) => `El campo ${c} no se admite`,
  nestedValidation: (c) => `${c} no es válido`,
};

/** ¿Es el mensaje por defecto (en inglés) de class-validator? Empiezan con el nombre del campo. */
const esPorDefecto = (propiedad: string, mensaje: string) =>
  mensaje.startsWith(`${propiedad} `) || mensaje.startsWith(`property ${propiedad} `)
  || /^each value in /.test(mensaje) || /^nested property /.test(mensaje);

function aplanar(errores: ValidationError[], prefijo = ''): string[] {
  return errores.flatMap((e) => {
    const nombre = prefijo ? `${prefijo}.${e.property}` : e.property;
    const propios = Object.entries(e.constraints ?? {}).map(([regla, mensaje]) => {
      if (!esPorDefecto(e.property, mensaje)) return mensaje;
      const traducir = TRADUCCIONES[regla];
      return traducir ? traducir(campo(nombre), mensaje) : `${campo(nombre)} no es válido`;
    });
    return [...propios, ...aplanar(e.children ?? [], nombre)];
  });
}

/** Para `new ValidationPipe({ exceptionFactory })`. */
export const errorDeValidacion = (errores: ValidationError[]) =>
  new BadRequestException(aplanar(errores));
