'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits, Events, ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState,
  AudioPlayerStatus, VoiceConnectionStatus, NoSubscriberBehavior, getVoiceConnection, StreamType,
} = require('@discordjs/voice');

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error('Missing DISCORD_TOKEN. Put it in .env as DISCORD_TOKEN=*** or set the env var.');
  process.exit(1);
}

// Prefer the yt-dlp binary next to this file, fall back to one on PATH.
// shortcut: no auto-update — re-download yt-dlp.exe from github.com/yt-dlp/yt-dlp/releases when YouTube breaks.
const localYtdlp = path.join(__dirname, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP = fs.existsSync(localYtdlp) ? localYtdlp : 'yt-dlp';
const FFMPEG = require('ffmpeg-static');

// guildId -> { queue: {title,url}[], player, textChannelId, current }
const guilds = new Map();

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let out = '', err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `exit ${code}`))));
  });
}

// Top YouTube match for a search query.
async function searchYouTube(query) {
  const out = await run(YTDLP, [
    `ytsearch1:${query}`, '--flat-playlist', '--no-warnings',
    '--print', '%(title)s ::: https://www.youtube.com/watch?v=%(id)s',
  ]);
  const line = out.trim().split('\n')[0];
  if (!line) throw new Error('no results');
  const sep = line.lastIndexOf(' ::: ');
  return { title: line.slice(0, sep), url: line.slice(sep + 5) };
}

// Stream a track as Ogg/Opus: yt-dlp stdout -> ffmpeg -> ogg on stdout.
// Resolves with the ffmpeg output stream once the first audio bytes arrive.
function streamTrack(url) {
  return new Promise((resolve, reject) => {
    const ytdlp = spawn(YTDLP, ['-f', 'bestaudio', '-o', '-', '--no-playlist', '--quiet', '--no-warnings', url]);
    const ffmpeg = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0', '-vn', '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg', 'pipe:1',
    ]);
    let err = '';
    ytdlp.stderr.on('data', (d) => (err += d));
    ytdlp.stdout.pipe(ffmpeg.stdin);
    ytdlp.stdout.on('error', () => {});
    ffmpeg.stdin.on('error', () => {});

    const fail = (fallback) => {
      ytdlp.kill(); ffmpeg.kill();
      reject(new Error(err.trim() || fallback));
    };
    const timer = setTimeout(() => fail('stream timed out'), 30_000);
    ytdlp.on('close', (code) => { if (code) { clearTimeout(timer); fail('yt-dlp failed'); } });
    ffmpeg.on('error', (e) => { clearTimeout(timer); fail(`ffmpeg: ${e.message}`); });
    // 'readable' + read (not 'data') so the first chunk is captured before flowing mode starts.
    ffmpeg.stdout.on('readable', function onReadable() {
      const chunk = ffmpeg.stdout.read();
      if (!chunk) return;
      clearTimeout(timer);
      ffmpeg.stdout.removeListener('readable', onReadable);
      ffmpeg.stdout.unshift(chunk);
      resolve(ffmpeg.stdout);
    });
  });
}

// Plays the next queued track; leaves the channel when the queue runs dry.
async function playNext(guild) {
  const state = guilds.get(guild.id);
  if (!state) return;
  const track = state.queue.shift();
  if (!track) {
    // Stay in the channel for a while in case someone queues another song.
    clearTimeout(state.leaveTimer);
    state.leaveTimer = setTimeout(() => {
      const st = guilds.get(guild.id);
      if (st === state && !st.queue.length && st.player.state.status === AudioPlayerStatus.Idle) {
        guilds.delete(guild.id);
        getVoiceConnection(guild.id)?.destroy();
      }
    }, 60_000);
    return;
  }
  clearTimeout(state.leaveTimer);
  const say = (text) => guild.channels.cache.get(state.textChannelId)?.send(text).catch(() => {});
  try {
    const stream = await streamTrack(track.url);
    const nowPlaying = `Now playing: [${track.title}](${track.url})`;
    if (state.queue.length) {
      const lines = state.queue.slice(0, 5).map((t, i) => `${i + 1}. ${t.title}`);
      const more = state.queue.length > 5 ? `\n…and ${state.queue.length - 5} more` : '';
      say(`${nowPlaying}\n\nUp next:\n${lines.join('\n')}${more}`);
    } else {
      say(nowPlaying);
    }
    state.current = track.title;
    state.player.play(createAudioResource(stream, { inputType: StreamType.OggOpus }));
  } catch (err) {
    say(`Could not play **${track.title}**: ${err.message}`);
    await playNext(guild);
  }
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

const commands = [
  {
    name: 'play',
    description: 'Play a song from YouTube (name or URL)',
    options: [{ name: 'query', type: 3, description: 'Song name or YouTube URL', required: true }],
  },
  { name: 'queue', description: 'Show what is playing and what is up next' },
  { name: 'skip', description: 'Skip the current song' },
  { name: 'stop', description: 'Clear the queue and leave the voice channel' },
];

client.once(Events.ClientReady, async (c) => {
  await c.application.commands.set(commands);
  console.log(`Logged in as ${c.user.tag} — run /play in any server.`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inGuild()) return;
  const { guild, member } = interaction;
  const state = guilds.get(guild.id);

  try {
    if (interaction.commandName === 'play') {
      const query = interaction.options.getString('query', true);
      const voiceChannel = member.voice.channel;
      if (!voiceChannel || (voiceChannel.type !== ChannelType.GuildVoice && voiceChannel.type !== ChannelType.GuildStageVoice)) {
        return interaction.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
      }
      const perms = voiceChannel.permissionsFor(guild.members.me);
      if (!perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
        return interaction.reply({ content: `I need Connect and Speak permission in ${voiceChannel}.`, flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply();
      let track;
      try {
        track = /^https?:\/\//.test(query) ? { title: query, url: query } : await searchYouTube(query);
      } catch (err) {
        return interaction.editReply(`Could not find anything for "${query}": ${err.message}`);
      }

      let connection = getVoiceConnection(guild.id);
      if (!connection || connection.state.status === VoiceConnectionStatus.Destroyed) {
        connection = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
          selfDeaf: true,
        });
        connection.on('error', (err) => console.error('[voice]', err.message));
        await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
      }

      let player = state?.player;
      if (!player) {
        player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
        player.on(AudioPlayerStatus.Idle, () => setTimeout(() => playNext(guild).catch((err) => console.error('[playNext]', err)), 2000));
        player.on('error', (err) => { console.error('[player]', err.message); player.stop(); });
        connection.subscribe(player);
        guilds.set(guild.id, { queue: [], player, textChannelId: interaction.channelId });
      }
      const st = guilds.get(guild.id);
      st.textChannelId = interaction.channelId;
      const wasPlaying = st.queue.length > 0 || player.state.status !== AudioPlayerStatus.Idle;
      st.queue.push(track);

      if (wasPlaying) {
        return interaction.editReply(`Queued: **${track.title}**`);
      }
      await interaction.editReply(`Loading: **${track.title}**...`);
      playNext(guild);
    } else if (interaction.commandName === 'skip') {
      if (!state || state.player.state.status === AudioPlayerStatus.Idle) {
        return interaction.reply({ content: 'Nothing is playing.', flags: MessageFlags.Ephemeral });
      }
      interaction.reply('Skipped.');
      state.player.stop(); // fires Idle -> playNext
    } else if (interaction.commandName === 'queue') {
      if (!state || (!state.queue.length && state.player.state.status === AudioPlayerStatus.Idle)) {
        return interaction.reply({ content: 'The queue is empty.', flags: MessageFlags.Ephemeral });
      }
      const lines = state.queue.slice(0, 10).map((t, i) => `${i + 1}. ${t.title}`);
      const more = state.queue.length > 10 ? `\n…and ${state.queue.length - 10} more` : '';
      const now = state.current && state.player.state.status !== AudioPlayerStatus.Idle ? `Now playing: **${state.current}**\n` : '';
      interaction.reply(`${now}Up next:\n${lines.join('\n') || '(nothing)'}${more}`);
    } else if (interaction.commandName === 'stop') {
      guilds.delete(guild.id);
      getVoiceConnection(guild.id)?.destroy();
      interaction.reply('Stopped and left the voice channel.');
    }
  } catch (err) {
    console.error(err);
    const content = `Something went wrong: ${err.message}`;
    if (interaction.deferred) await interaction.editReply(content).catch(() => {});
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

client.login(token);
