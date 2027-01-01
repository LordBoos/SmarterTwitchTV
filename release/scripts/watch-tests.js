/* Checks of the watch reporter (PlayWatch): who gets a minute-watched event, when, and that its gzip payload is valid. */
const fs = require('fs');
const vm = require('vm');
const zlib = require('zlib');
const assert = require('assert');
let passed = 0;
function check(value, label) {
    assert.ok(value, label);
    passed++;
}

const row = (id, channelId, login, game, gameId) => {
    const r = [];
    r[3] = game;
    r[6] = login;
    r[7] = id;
    r[14] = channelId;
    r[18] = gameId;
    return {data: r};
};

function sandbox() {
    const http = [];
    const logs = [];
    const s = {
        btoa: t => Buffer.from(t, 'latin1').toString('base64'),
        noop_fun: function noop_fun() {},
        Main_Log: t => logs.push(t),
        FullxmlHttpGet: (...a) => http.push(a),
        KickApi_IsKickId: id => String(id).indexOf('kick:') === 0,
        AddUser_UserHasToken: () => s.token,
        AddUser_UsernameArray: [{id: '42', access_token: 'tok'}],
        OSInterface_getPlaybackState: () => s.playing,
        Play_isEndDialogVisible: () => s.endDialog,
        Play_StayDialogVisible: () => false,
        PlayClip_BaseUrl: 'https://gql.twitch.tv/gql',
        clientIdHeader: 'Client-ID',
        Bearer_Header: 'Authorization',
        Main_OAuth: 'OAuth ',
        AddCode_backup_client_id: 'cid',
        token: true,
        playing: true,
        endDialog: false,
        Main_isStopped: false,
        Play_isOn: true,
        Play_MultiEnable: false,
        PlayExtra_PicturePicture: false,
        Play_data: row('b1', '100', 'streamer', 'Pokémon 🎮', '7'),
        PlayExtra_data: {data: []},
        Play_MultiArray: [{data: []}, {data: []}, {data: []}, {data: []}]
    };
    vm.createContext(s);
    vm.runInContext(fs.readFileSync('app/specific/PlayWatch.js', 'utf8'), s, {filename: 'PlayWatch.js'});
    s.http = http;
    s.logs = logs;
    // Ticks once and returns the decoded events sent by that tick
    s.tick = () => {
        http.length = 0;
        s.PlayWatch_Tick();
        return http.filter(a => a[2].name === 'PlayWatch_Result').map(a => {
            const input = JSON.parse(a[7]).variables.input;
            return JSON.parse(zlib.gunzipSync(Buffer.from(input.data, 'base64')).toString('utf8'));
        });
    };
    return s;
}

{
    const s = sandbox();
    check(s.tick().length === 0, 'the first tick only starts the count, a full minute was not watched yet');
    const events = s.tick();
    check(events.length === 1 && events[0].length === 1 && events[0][0].event === 'minute-watched', 'one event after a watched minute');
    const p = events[0][0].properties;
    check(p.channel_id === '100' && p.broadcast_id === 'b1' && p.channel === 'streamer' && p.user_id === '42', 'event names the channel, broadcast and user');
    check(p.player === 'site' && p.live === true && p.logged_in === true && p.minutes_logged === 1, 'fields Twitch requires to credit the minute');
    check(p.game === 'Pokémon 🎮' && p.game_id === '7', 'non ASCII game name survives the gzip');
    const a = s.http[0];
    const body = JSON.parse(a[7]);
    check(a[0] === 'https://gql.twitch.tv/gql' && a[6] === 'POST' && /sendSpadeEvents/.test(body.query), 'sent through the GQL mutation');
    check(body.variables.input.repository === 'twilight' && body.variables.input.encoding === 'GZIP_B64', 'without these Twitch answers 204 and drops the event');
    check(JSON.stringify(a[1]) === '[["Client-ID","cid"],["Authorization","OAuth tok"]]', 'user token headers');
    check(a[2].name === 'PlayWatch_Result' && a[3].name, 'callbacks are named functions, the bridge calls them by name');
    check(s.tick()[0][0].properties.minutes_logged === 2, 'minutes are counted per broadcast');
}
{
    const s = sandbox();
    const off = (label, change, undo) => {
        s.tick();
        check(s.tick().length === 1, label + ': sent before');
        change();
        check(s.tick().length === 0, label + ': nothing sent');
        undo();
        check(s.tick().length === 0, label + ': the count restarts');
    };
    off('paused', () => (s.playing = false), () => (s.playing = true));
    off('logged out', () => (s.token = false), () => (s.token = true));
    off('player closed', () => (s.Play_isOn = false), () => (s.Play_isOn = true));
    off('app in background', () => (s.Main_isStopped = true), () => (s.Main_isStopped = false));
    off('stream ended', () => (s.endDialog = true), () => (s.endDialog = false));
    off('kick stream', () => (s.Play_data = row('kick:1', 'kick:x', 'x')), () => (s.Play_data = row('b1', '100', 'streamer')));
    check(!('game' in s.tick()[0][0].properties), 'no category, no game fields');
    s.Play_data = row('b2', '200', 'other');
    check(s.tick().length === 0 && s.tick()[0][0].properties.channel_id === '200', 'a channel switch starts a new count');
}
{
    const s = sandbox();
    s.PlayExtra_data = row('b2', '200', 'second');
    s.tick();
    check(s.tick().length === 1, 'left over second player data is ignored outside of 50/50 and PiP');
    s.PlayExtra_PicturePicture = true;
    s.tick();
    check(s.tick().map(e => e[0].properties.channel).join() === 'streamer,second', '50/50 and PiP report both streams');
    s.Play_MultiEnable = true;
    s.Play_MultiArray = [row('b3', '300', 'm1'), {data: []}, row('kick:1', 'kick:x', 'x'), row('b4', '400', 'm4')];
    s.tick();
    check(s.tick().map(e => e[0].properties.channel).join() === 'm1,m4', 'multistream reports its Twitch streams, skips empty slots and Kick');
}
{
    const s = sandbox();
    s.PlayWatch_Result({status: 200, responseText: '{"data":{"sendSpadeEvents":{"statusCode":204}}}'});
    check(s.logs.length === 0, 'an accepted event is not logged');
    s.PlayWatch_Result({status: 401, responseText: 'x'});
    s.PlayWatch_Result({status: 200, responseText: '{"errors":[{"message":"no"}]}'});
    s.PlayWatch_Result({status: 0, responseText: ''});
    check(s.logs.length === 3, 'a refused event is logged and nothing else happens');
}
{
    const s = sandbox();
    s.tick();
    check(s.http.length === 0, 'bonus: not asked before the first watched minute');
    s.tick();
    const ask = s.http.filter(a => a[2].name === 'PlayWatch_BonusResult');
    check(ask.length === 1 && /availableClaim/.test(JSON.parse(ask[0][7]).query) && JSON.parse(ask[0][7]).variables.id === '100', 'bonus: asked for the watched channel');
    const answer = (communityPoints, status) => {
        s.http.length = 0;
        s.PlayWatch_BonusResult({status: status || 200, responseText: JSON.stringify({data: {channel: {id: '100', self: {communityPoints}}}})});
        return s.http;
    };
    check(answer({availableClaim: null}).length === 0, 'bonus: nothing to claim');
    check(answer(null).length === 0, 'bonus: channel without channel points');
    check(answer({availableClaim: {id: 'c1'}}, 401).length === 0, 'bonus: a refused request claims nothing');
    s.http.length = 0;
    ['', 'not json', '{"data":{"channel":null}}', '{"errors":[]}'].forEach(t => s.PlayWatch_BonusResult({status: 200, responseText: t}));
    check(s.http.length === 0, 'bonus: a broken answer is ignored');
    const claim = answer({availableClaim: {id: 'c1'}});
    const body = JSON.parse(claim[0][7]);
    check(claim.length === 1 && /claimCommunityPoints/.test(body.query), 'bonus: an available bonus is claimed');
    check(JSON.stringify(body.variables) === '{"input":{"channelID":"100","claimID":"c1"}}' && claim[0][1][1][1] === 'OAuth tok', 'bonus: claim names the channel and the bonus, user token');
    s.logs.length = 0;
    s.PlayWatch_ClaimResult({status: 200, responseText: '{"data":{"claimCommunityPoints":{"currentPoints":60,"error":null}}}'});
    check(s.logs.length === 0, 'bonus: a successful claim is not logged');
    s.PlayWatch_ClaimResult({status: 200, responseText: '{"data":{"claimCommunityPoints":{"currentPoints":null,"error":{"code":"NOT_FOUND"}}}}'});
    s.PlayWatch_ClaimResult({status: 0, responseText: ''});
    check(s.logs.length === 2, 'bonus: a failed claim is logged');
    s.token = false;
    check(answer({availableClaim: {id: 'c1'}}).length === 0, 'bonus: logged out while waiting for the answer');
}
{
    const index = fs.readFileSync('app/index.html', 'utf8');
    check(index.indexOf('specific/PlayWatch.js') !== -1, 'the module is loaded');
    const main = fs.readFileSync('app/specific/Main.js', 'utf8');
    check(/Main_setInterval\(PlayWatch_Tick, 60000/.test(main), 'the timer is started');
}

console.log(passed + ' watch reporter checks passed');
