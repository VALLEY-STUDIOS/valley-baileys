// lib/addons/valley-audio-sticker.js
// Suporte a figurinha com áudio direto no baileys-mod:
//  - encode: embrulha stickerMessage.audioMessage no audioStickerMessage (campo 134)
//  - decode: recupera o áudio que o proto desconhece
//  - JSON: inclui audioStickerMessage/audioMessage no toJSON
// Carregado automaticamente pelo pacote (lib/index.js).

import { proto } from '../../WAProto/index.js';

const TAG_AUDIO_STICKER = Buffer.from([0xb2, 0x08]); // Message campo 134
const TAG_STICKER_AUDIO = Buffer.from([0xd2, 0x01]); // StickerMessage campo 26
const AUDIO_STICKER_INNER = Symbol('valleyAudioStickerInner');

const lerVarint = (buffer, posicao) => {
  let valor = 0;
  let deslocamento = 0;
  let byte;

  do {
    byte = buffer[posicao++];
    if (byte === undefined) return null;

    valor += (byte & 0x7f) * Math.pow(2, deslocamento);
    deslocamento += 7;
  } while (byte & 0x80);

  return { valor, posicao };
};

const extrairCampo = (buffer, campoProcurado) => {
  let posicao = 0;

  while (posicao < buffer.length) {
    const tag = lerVarint(buffer, posicao);
    if (!tag) return null;

    posicao = tag.posicao;

    const numeroCampo = Math.floor(tag.valor / 8);
    const wireType = tag.valor & 7;

    if (wireType === 0) {
      const lido = lerVarint(buffer, posicao);
      if (!lido) return null;
      posicao = lido.posicao;
    } else if (wireType === 1) {
      posicao += 8;
    } else if (wireType === 2) {
      const tamanho = lerVarint(buffer, posicao);
      if (!tamanho) return null;

      posicao = tamanho.posicao;
      const fim = posicao + tamanho.valor;

      if (fim > buffer.length) return null;

      if (numeroCampo === campoProcurado) {
        return Buffer.from(buffer.subarray(posicao, fim));
      }

      posicao = fim;
    } else if (wireType === 5) {
      posicao += 4;
    } else {
      return null;
    }
  }

  return null;
};

const fatiarBruto = (reader, length) => {
  if (reader?.buf) {
    const inicio = typeof reader.pos === 'number' ? reader.pos : 0;
    const fim = length === undefined ? reader.len : inicio + length;

    if (
      typeof fim !== 'number' ||
      fim <= inicio ||
      fim > reader.buf.length
    ) {
      return null;
    }

    return reader.buf.subarray(inicio, fim);
  }

  if (reader && typeof reader.length === 'number') {
    if (typeof length === 'number' && length <= reader.length) {
      return reader.subarray(0, length);
    }

    return reader;
  }

  return null;
};

export const corrigirProtobufAudioSticker = (p = proto) => {
  const M = p?.Message;

  if (!M || M.__valleyStickerPatched) return false;

  // ---------- ENCODE ----------

  if (M.StickerMessage) {
    const codificarFigurinha = M.StickerMessage.encode;

    M.StickerMessage.encode = function (mensagem, escritor) {
      const audio = mensagem?.audioMessage;

      if (audio && Object.prototype.hasOwnProperty.call(mensagem, 'audioMessage')) {
        delete mensagem.audioMessage;
      }

      const resultado = codificarFigurinha.call(this, mensagem, escritor);

      if (audio && M.AudioMessage) {
        mensagem.audioMessage = audio;

        M.AudioMessage.encode(
          audio,
          resultado.uint32(210).fork()
        ).ldelim();
      }

      return resultado;
    };

    if (typeof M.StickerMessage.fromObject === 'function') {
      const converterFigurinha = M.StickerMessage.fromObject;

      M.StickerMessage.fromObject = function (objeto) {
        const msg = converterFigurinha.call(this, objeto);

        if (objeto?.audioMessage) {
          msg.audioMessage = M.AudioMessage?.fromObject
            ? M.AudioMessage.fromObject(objeto.audioMessage)
            : objeto.audioMessage;
        }

        return msg;
      };
    }
  }

  const codificarMensagem = M.encode;

  M.encode = function (mensagem, escritor) {
    let audioSticker = mensagem?.audioStickerMessage;
    let autoWrap = false;
    let stickerOriginal = null;

    // relay/JSON de figurinha + áudio sem o wrapper: embrulha
    if (
      !audioSticker &&
      mensagem?.[AUDIO_STICKER_INNER] !== true &&
      mensagem?.stickerMessage?.audioMessage &&
      Object.prototype.hasOwnProperty.call(mensagem, 'stickerMessage')
    ) {
      stickerOriginal = mensagem.stickerMessage;

      const interno = { stickerMessage: stickerOriginal };
      interno[AUDIO_STICKER_INNER] = true;

      audioSticker = { message: interno };
      autoWrap = true;
    }

    if (audioSticker) {
      if (audioSticker?.message && typeof audioSticker.message === 'object') {
        // evita embrulhar o conteúdo interno outra vez
        audioSticker.message[AUDIO_STICKER_INNER] = true;
      }

      delete mensagem.stickerMessage;
      delete mensagem.audioStickerMessage;
    }

    const resultado = codificarMensagem.call(this, mensagem, escritor);

    if (audioSticker && M.FutureProofMessage) {
      mensagem.audioStickerMessage = audioSticker;

      M.FutureProofMessage.encode(
        audioSticker,
        resultado.uint32(1074).fork()
      ).ldelim();
    }

    if (autoWrap) {
      if (stickerOriginal) mensagem.stickerMessage = stickerOriginal;

      delete mensagem.audioStickerMessage;
    }

    return resultado;
  };

  if (typeof M.fromObject === 'function') {
    const converterMensagem = M.fromObject;

    M.fromObject = function (objeto) {
      const msg = converterMensagem.call(this, objeto);

      if (objeto?.audioStickerMessage) {
        const interno =
          objeto.audioStickerMessage.message ||
          objeto.audioStickerMessage;

        if (
          interno?.stickerMessage &&
          objeto.audioStickerMessage.message?.stickerMessage?.audioMessage
        ) {
          interno.stickerMessage.audioMessage =
            objeto.audioStickerMessage.message.stickerMessage.audioMessage;
        }

        msg.audioStickerMessage = { message: interno };

        delete msg.stickerMessage;

        if (interno) {
          Object.setPrototypeOf(msg, interno);
        }
      }

      return msg;
    };
  }

  // ---------- DECODE ----------

  if (M.StickerMessage && typeof M.StickerMessage.decode === 'function') {
    const decodificarSticker = M.StickerMessage.decode;

    M.StickerMessage.decode = function (reader, length) {
      const bruto = fatiarBruto(reader, length);
      const mensagem = decodificarSticker.call(this, reader, length);

      try {
        if (mensagem && bruto && M.AudioMessage) {
          if (bruto.indexOf(TAG_STICKER_AUDIO) !== -1) {
            const trecho = extrairCampo(bruto, 26);

            if (trecho) {
              mensagem.audioMessage = M.AudioMessage.decode(trecho);
            }
          }
        }
      } catch {}

      return mensagem;
    };
  }

  if (typeof M.decode === 'function') {
    const decodificarMensagem = M.decode;

    M.decode = function (reader, length) {
      const bruto = fatiarBruto(reader, length);
      const mensagem = decodificarMensagem.call(this, reader, length);

      try {
        if (mensagem && bruto && M.FutureProofMessage) {
          if (bruto.indexOf(TAG_AUDIO_STICKER) !== -1) {
            const trecho = extrairCampo(bruto, 134);

            if (trecho) {
              const futuro = M.FutureProofMessage.decode(trecho);

              if (futuro?.message?.stickerMessage) {
                mensagem.audioStickerMessage = futuro;
              }
            }
          }
        }
      } catch {}

      return mensagem;
    };
  }

  // ---------- JSON ----------

  if (M.StickerMessage?.prototype?.toJSON) {
    const stickerParaJson = M.StickerMessage.prototype.toJSON;

    M.StickerMessage.prototype.toJSON = function () {
      const objeto = stickerParaJson.call(this) || {};

      if (this.audioMessage) {
        objeto.audioMessage =
          typeof this.audioMessage.toJSON === 'function'
            ? this.audioMessage.toJSON()
            : this.audioMessage;
      }

      return objeto;
    };
  }

  if (M.prototype?.toJSON) {
    const mensagemParaJson = M.prototype.toJSON;

    M.prototype.toJSON = function () {
      const objeto = mensagemParaJson.call(this) || {};

      if (this.stickerMessage && !this.audioStickerMessage) {
        objeto.stickerMessage =
          typeof this.stickerMessage.toJSON === 'function'
            ? this.stickerMessage.toJSON()
            : this.stickerMessage;
      }

      if (this.audioStickerMessage) {
        const interno =
          this.audioStickerMessage.message ||
          this.audioStickerMessage;

        objeto.audioStickerMessage = {
          message:
            interno && typeof interno.toJSON === 'function'
              ? interno.toJSON()
              : interno
        };
      }

      return objeto;
    };
  }

  M.__valleyStickerPatched = true;

  return true;
};

corrigirProtobufAudioSticker(proto);

export default corrigirProtobufAudioSticker;
