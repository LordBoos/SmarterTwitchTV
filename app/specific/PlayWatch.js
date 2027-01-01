/*
 * Copyright (c) 2017–present YofarDev
 *
 * This file is part of SmarterTwitchTV <https://github.com/YofarDev/SmarterTwitchTV>
 *
 * SmarterTwitchTV is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * SmarterTwitchTV is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with SmarterTwitchTV.  If not, see <https://github.com/fgl27/SmartTwitchTV/blob/master/LICENSE>.
 *
 */

//Watch reporter: Twitch credits channel points, watch time and watch streaks only to viewers whose
//client reports a 'minute-watched' event for every minute, requesting the video is not enough.
//Only what is really playing in the player is reported, with the logged in user token.
//Twitch credits at most two channels at once, in multistream it picks which ones.

//Broadcast id -> full minutes reported, only of the streams playing on the last tick
var PlayWatch_Minutes = {};
var PlayWatch_TickId;

var PlayWatch_Query = 'mutation SendEvents($input: SendSpadeEventsInput!) { sendSpadeEvents(input: $input) { statusCode } }';
var PlayWatch_BonusQuery = 'query PlayWatchBonus($id: ID!) { channel(id: $id) { id self { communityPoints { availableClaim { id } } } } }';
var PlayWatch_ClaimQuery =
    'mutation ClaimCommunityPoints($input: ClaimCommunityPointsInput!) { claimCommunityPoints(input: $input) { currentPoints error { code } } }';

//Rows of the Twitch live streams playing now, empty when paused, stopped or logged out
function PlayWatch_Streams() {
    if (
        !Play_isOn ||
        Main_isStopped ||
        !AddUser_UserHasToken() ||
        Play_isEndDialogVisible() ||
        Play_StayDialogVisible() ||
        !OSInterface_getPlaybackState()
    ) {
        return [];
    }

    var players = [Play_data];

    if (Play_MultiEnable) players = Play_MultiArray;
    else if (PlayExtra_PicturePicture) players = [Play_data, PlayExtra_data];

    return players
        .map(function (player) {
            return player.data;
        })
        .filter(function (data) {
            return data.length > 0 && data[7] && data[14] && !KickApi_IsKickId(data[14]);
        });
}

//Runs every minute, a stream is reported when it was already playing on the previous tick
function PlayWatch_Tick() {
    var minutes = {};

    PlayWatch_Streams().forEach(function (data) {
        var id = data[7];

        minutes[id] = PlayWatch_Minutes.hasOwnProperty(id) ? PlayWatch_Minutes[id] + 1 : 0;

        if (minutes[id]) {
            PlayWatch_Send(data, minutes[id]);
            PlayWatch_Post(PlayWatch_BonusQuery, {id: data[14]}, PlayWatch_BonusResult);
        }
    });

    PlayWatch_Minutes = minutes;
}

function PlayWatch_Send(data, minutes) {
    var properties = {
        channel_id: data[14],
        broadcast_id: data[7],
        channel: data[6],
        player: 'site', //Without it Twitch accepts the event but credits nothing
        user_id: AddUser_UsernameArray[0].id,
        logged_in: true,
        live: true,
        minutes_logged: minutes
    };

    if (data[3] && data[18]) {
        properties.game = data[3];
        properties.game_id = data[18];
    }

    PlayWatch_Post(
        PlayWatch_Query,
        {
            //repository and encoding are required, without them Twitch answers 204 and drops the event
            input: {
                data: PlayWatch_Gzip(JSON.stringify([{event: 'minute-watched', properties: properties}])),
                repository: 'twilight',
                encoding: 'GZIP_B64'
            }
        },
        PlayWatch_Result
    );
}

function PlayWatch_Post(query, variables, callback) {
    FullxmlHttpGet(
        PlayClip_BaseUrl,
        [
            [clientIdHeader, AddCode_backup_client_id],
            [Bearer_Header, Main_OAuth + AddUser_UsernameArray[0].access_token]
        ],
        callback,
        noop_fun,
        0,
        0,
        'POST',
        JSON.stringify({query: query, variables: variables})
    );
}

//The bonus chest the site shows every 15 minutes or so, claimed as soon as it is available
function PlayWatch_BonusResult(obj) {
    var channel, claim;

    if (obj.status !== 200 || !AddUser_UserHasToken()) return;

    try {
        channel = JSON.parse(obj.responseText).data.channel;
        claim = channel.self.communityPoints.availableClaim;
    } catch (e) {
        return; //The channel has no channel points
    }

    if (claim) PlayWatch_Post(PlayWatch_ClaimQuery, {input: {channelID: channel.id, claimID: claim.id}}, PlayWatch_ClaimResult);
}

//A failed claim stays available, the next minute tries again
function PlayWatch_ClaimResult(obj) {
    if (obj.status !== 200 || !/"error":\s*null/.test(obj.responseText)) {
        Main_Log('PlayWatch_ClaimResult ' + obj.status + ' ' + obj.responseText);
    }
}

//A failed report only loses its minute. The token is not validated from here, a background
//report must never be what logs the user out
function PlayWatch_Result(obj) {
    if (obj.status !== 200 || !/"statusCode":\s*204/.test(obj.responseText)) {
        Main_Log('PlayWatch_Result ' + obj.status + ' ' + obj.responseText);
    }
}

//JSON text to base64 gzip. Old WebViews have no CompressionStream, so the data goes in one
//stored (not compressed) deflate block, that limits it to 65535 bytes and an event has under 1000
function PlayWatch_Gzip(json) {
    //JSON escapes keep the text ASCII, one byte per char
    var text = json.replace(/[^\x00-\x7e]/g, function (c) {
            return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
        }),
        len = text.length,
        crc = -1,
        i,
        j;

    for (i = 0; i < len; i++) {
        crc ^= text.charCodeAt(i);
        for (j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }

    return btoa(
        '\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\x01' +
            PlayWatch_Bytes(len, 2) +
            PlayWatch_Bytes(~len, 2) +
            text +
            PlayWatch_Bytes(~crc, 4) +
            PlayWatch_Bytes(len, 4)
    );
}

//Little endian bytes of a number
function PlayWatch_Bytes(value, count) {
    var bytes = '';

    while (count--) {
        bytes += String.fromCharCode(value & 255);
        value >>>= 8;
    }

    return bytes;
}
